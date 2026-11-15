// SPDX-License-Identifier: GPL-3.0-or-later
// 初始化 Codex 的 Windows 沙箱（m1-spec 4.4、7.2，D-164）：起一个短命的 app-server，
// 先查 `windowsSandbox/readiness`，已经就绪就不再执行（动作可重放）；否则 `windowsSandbox/setupStart`，
// `mode` 只用 elevated（要你在 UAC 里点一次）。setupStart 立即返回，完成时收到 `windowsSandbox/setupCompleted`；
// Codex 自己不设超时（等 UAC），超时由平台设。进程由平台的进程管理器启动，结束时整棵进程树一起结束。
import type { ManagedChild, ProcessManager, ProcessOwnerKind } from "@opendots/contracts";
import { appServerArgs } from "./config.ts";
import { CLIENT_INFO } from "./driver.ts";
import { JsonRpcConnection, RpcClosedError } from "./jsonrpc.ts";
import { errorMessage, silentAdapterLogger, type AdapterLogger } from "./logger.ts";
import type { NotificationParams } from "./protocol.ts";

export interface WindowsSandboxSetupOptions {
  processManager: ProcessManager;
  codexBinary: string;
  /** app-server 的环境（白名单 + CODEX_HOME，和 Agent 用的同一个 CODEX_HOME，D-166）。 */
  env: Record<string, string>;
  /** app-server 的工作目录。 */
  cwd: string;
  platform: string;
  /** 进程登记在谁名下。 */
  owner: { kind: ProcessOwnerKind; id: string };
  signal?: AbortSignal;
  /** 等 setupCompleted 的超时，默认 10 分钟（要等你在 UAC 里点）。 */
  timeoutMs?: number;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  logger?: AdapterLogger;
}

export interface WindowsSandboxSetupResult {
  readiness: string | null;
  message: string | null;
}

/** 初始化失败（Codex 报错、超时、被取消）。重试没有意义：每次都会再弹 UAC。 */
export class WindowsSandboxSetupError extends Error {
  readonly kind: "failed" | "timeout" | "cancelled";
  constructor(kind: "failed" | "timeout" | "cancelled", message: string) {
    super(message);
    this.name = "WindowsSandboxSetupError";
    this.kind = kind;
  }
}

type Completed = NotificationParams<"windowsSandbox/setupCompleted">;

/** 等第一个满足条件的值，超时或取消就失败。 */
function waitFor<T>(
  o: { timeoutMs: number; timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout }; signal?: AbortSignal },
  what: Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => finish(() => reject(new WindowsSandboxSetupError("cancelled", "Windows 沙箱初始化被取消")));
    const t = o.timers.setTimeout(
      () => finish(() => reject(new WindowsSandboxSetupError("timeout", `Windows 沙箱初始化超时（${Math.round(o.timeoutMs / 1000)} 秒内没有完成）`))),
      o.timeoutMs,
    );
    let done = false;
    function finish(fn: () => void): void {
      if (done) return;
      done = true;
      o.timers.clearTimeout(t);
      o.signal?.removeEventListener("abort", onAbort);
      fn();
    }
    if (o.signal?.aborted) return onAbort();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    what.then(
      (v) => finish(() => resolve(v)),
      (e: unknown) => finish(() => reject(e)),
    );
  });
}

export async function setupWindowsSandbox(o: WindowsSandboxSetupOptions): Promise<WindowsSandboxSetupResult> {
  const logger = o.logger ?? silentAdapterLogger;
  const timers = o.timers ?? { setTimeout, clearTimeout };
  const timeoutMs = o.timeoutMs ?? 10 * 60_000;
  if (o.signal?.aborted) throw new WindowsSandboxSetupError("cancelled", "Windows 沙箱初始化被取消");
  // readiness 按 CODEX_HOME 和沙箱实现算，所以 app-server 也带上 elevated。
  const child: ManagedChild = await o.processManager.spawn({
    owner: o.owner,
    agentId: null,
    generation: 0,
    command: o.codexBinary,
    args: appServerArgs(o.platform, "elevated"),
    cwd: o.cwd,
    env: o.env,
  });
  let stderr = "";
  child.onStderr((c) => (stderr = (stderr + c).slice(-4000)));
  let onCompleted: (n: Completed) => void = () => {};
  const completed = new Promise<Completed>((resolve) => (onCompleted = resolve));
  const conn = new JsonRpcConnection(child, {
    onRequest: (r) => conn.respondError(r.id, -32601, "初始化沙箱时不处理服务端请求"),
    onNotification: (n) => {
      // setupCompleted 可能比 setupStart 的响应先到，所以监听从一开始就挂上。
      if (n.method === "windowsSandbox/setupCompleted") onCompleted(n.params as Completed);
    },
  });
  const work = async (): Promise<WindowsSandboxSetupResult> => {
    await conn.request("initialize", { clientInfo: { ...CLIENT_INFO }, capabilities: { experimentalApi: false, requestAttestation: false } });
    conn.notify("initialized");
    const before = await conn.request("windowsSandbox/readiness", undefined);
    if (before.status === "ready") return { readiness: "ready", message: "Windows 沙箱已经就绪，不需要初始化" };
    const started = await conn.request("windowsSandbox/setupStart", { mode: "elevated" });
    if (!started.started) throw new WindowsSandboxSetupError("failed", "Codex 没有开始初始化 Windows 沙箱");
    const done = await completed;
    if (!done.success) throw new WindowsSandboxSetupError("failed", `Windows 沙箱初始化失败：${done.error ?? "Codex 没有给出原因"}`);
    const after = await conn.request("windowsSandbox/readiness", undefined);
    return { readiness: after.status, message: after.status === "ready" ? null : `初始化完成，但 Codex 报告的状态是 ${after.status}` };
  };
  try {
    return await waitFor({ timeoutMs, timers, ...(o.signal ? { signal: o.signal } : {}) }, work());
  } catch (e) {
    if (e instanceof WindowsSandboxSetupError) throw e;
    const reason = e instanceof RpcClosedError ? `codex app-server 提前退出${stderr ? `：${stderr.trim()}` : ""}` : errorMessage(e);
    logger.warn("初始化 Windows 沙箱失败", { error: reason });
    throw new WindowsSandboxSetupError("failed", `Windows 沙箱初始化失败：${reason}`);
  } finally {
    try {
      child.closeStdin();
    } catch {
      // 已经关了
    }
    // 不管成没成，都结束整棵进程树（setup 程序可能还在等 UAC）。
    await o.processManager.terminate(child.processId, "stop").catch(() => undefined);
  }
}
