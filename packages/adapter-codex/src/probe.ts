// SPDX-License-Identifier: GPL-3.0-or-later
// probe（m1-spec 4.4）：`codex --version`、`codex login status`，再起一个短命的 app-server 读 `model/list`；
// Windows 上加 `windowsSandbox/readiness`（只作参考，D-165）。这几个进程不经过进程管理器，各有超时。
import { spawn as nodeSpawn } from "node:child_process";
import { CODEX_CAPABILITIES, type DriverProbe, type RuntimeDiagnostic } from "@opendots/contracts";
import { appServerArgs, supportsHostWorkspaceWrite } from "./config.ts";
import { JsonRpcConnection, type RpcTransport } from "./jsonrpc.ts";
import type { LoginGeneration } from "./login-generation.ts";
import { errorMessage, type AdapterLogger } from "./logger.ts";
import { TESTED_CODEX_VERSION, type ModelListResponse } from "./protocol.ts";

interface Readableish {
  on(event: "data", cb: (chunk: Buffer | string) => void): unknown;
}

/** probe 用到的子进程接口（node:child_process 的子集，测试里可以换成假的）。 */
export interface ProbeChild {
  stdout: Readableish;
  stderr: Readableish;
  stdin: { write(data: string): unknown; end(): unknown };
  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type ProbeSpawn = (command: string, args: string[], opts: { env: Record<string, string> }) => ProbeChild;

export interface ProbeOptions {
  loginTracker?: LoginGeneration;
  codexBinary: string;
  /** 自动发现也会给出绝对路径，不能由斜杠推断用户配置失效。 */
  binaryConfigured?: boolean;
  env: Record<string, string>;
  platform: string;
  windowsSandbox: "mxc" | "elevated" | null;
  logger: AdapterLogger;
  spawn: ProbeSpawn;
  /** 每一步的超时，默认 20 秒。 */
  timeoutMs: number;
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
}

export const defaultProbeSpawn: ProbeSpawn = (command, args, opts) =>
  nodeSpawn(command, args, { env: opts.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

class ProbeTimeout extends Error {
  constructor(what: string, ms: number) {
    super(`${what} 超时（${ms} 毫秒）`);
    this.name = "ProbeTimeout";
  }
}

function withTimeout<T>(o: Pick<ProbeOptions, "timers" | "timeoutMs">, what: string, p: Promise<T>, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = o.timers.setTimeout(() => {
      onTimeout();
      reject(new ProbeTimeout(what, o.timeoutMs));
    }, o.timeoutMs);
    p.then(
      (v) => {
        o.timers.clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        o.timers.clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** 跑一条命令，收集输出。 */
export function runCommand(
  o: Pick<ProbeOptions, "spawn" | "timers" | "timeoutMs">,
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = o.spawn(command, args, { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += String(c)));
  child.stderr.on("data", (c) => (stderr += String(c)));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
  try {
    child.stdin.end();
  } catch {
    // 有的实现没有 stdin
  }
  return withTimeout(o, `${command} ${args.join(" ")}`, done, () => child.kill());
}

export function parseVersion(text: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text);
  return m?.[1] ?? null;
}

/** 比较两个版本号的数字部分：负数表示 a 较低。 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function versionMessage(version: string | null): string | null {
  if (version === null) return "找不到 codex，或者读不到它的版本";
  if (version === TESTED_CODEX_VERSION) return null;
  // 同一数字版本的预发布版也可能改变协议。版本提示不决定沙箱能力。
  const c = compareVersions(version, TESTED_CODEX_VERSION);
  const relation = c < 0 ? "低于" : c > 0 ? "高于" : "不同于";
  return `Codex ${version} ${relation} OpenDots 的 App Server 协议基线 ${TESTED_CODEX_VERSION}，部分功能可能不兼容。请核对检测结果和审批卡上的权限`;
}

type AppProbe = Pick<ProbeOptions, "spawn" | "codexBinary" | "env" | "platform" | "windowsSandbox">;

function openProbe(o: AppProbe) {
  const child = o.spawn(o.codexBinary, appServerArgs(o.platform, o.windowsSandbox), { env: o.env });
  const stdoutListeners: ((c: string) => void)[] = [];
  child.stdout.on("data", (c) => {
    for (const l of stdoutListeners) l(String(c));
  });
  child.stderr.on("data", () => {});
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
    child.on("error", () => resolve({ code: null, signal: null }));
  });
  const transport: RpcTransport = {
    write: (d) => void child.stdin.write(d),
    onStdout: (l) => void stdoutListeners.push(l),
    exited,
  };
  const conn = new JsonRpcConnection(transport, {
    onRequest: (r) => conn.respondError(r.id, -32601, "probe 不处理服务端请求"),
  });
  const initialize = async () => {
    await conn.request("initialize", {
      clientInfo: { name: "opendots", title: "OpenDots", version: "0.1.0" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    conn.notify("initialized");
  };
  const close = () => {
    try {
      child.stdin.end();
    } catch {
      // 已经关了
    }
    child.kill();
  };
  return { conn, initialize, close, child };
}

/** 只查询当前 CLI 登录的额度。不会打开对话、启动 turn 或读取登录文件。 */
export async function readCodexQuota(o: AppProbe, signal: AbortSignal,
    verification?: { loginTracker: LoginGeneration; expected: string }) {
  signal.throwIfAborted();
  const { conn, initialize, close } = openProbe(o);
  const abort = () => close();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await initialize();
    signal.throwIfAborted();
    const verify = async () => {
      if (!verification) return;
      const generation = await verification.loginTracker.observe(conn, { timers: { setTimeout, clearTimeout }, timeoutMs: 5000 });
      signal.throwIfAborted();
      if (!generation || generation !== verification.expected) throw new Error("Codex 登录已变化，请重新检测后刷新额度");
    };
    await verify();
    const limits = await conn.request("account/rateLimits/read", { excludeResetCreditDetails: true });
    await verify();
    return limits;
  } finally {
    signal.removeEventListener("abort", abort);
    if (!signal.aborted) close();
  }
}

/** 起一个短命的 app-server：model/list，Windows 上加 windowsSandbox/readiness。 */
export async function queryAppServer(o: ProbeOptions): Promise<{ models: string[]; readiness: string | null; loginGeneration?: string }> {
  const { conn, initialize, close, child } = openProbe(o);
  const work = async () => {
    await initialize();
    const models: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const r: ModelListResponse = await conn.request("model/list", cursor ? { cursor } : {});
      for (const m of r.data) if (!m.hidden) models.push(m.id);
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    let readiness: string | null = null;
    if (o.platform === "win32") {
      const r = await conn.request("windowsSandbox/readiness", undefined);
      readiness = r.status;
    }
    return { models, readiness };
  };
  try {
    const result = await withTimeout(o, "codex app-server model/list", work(), () => child.kill());
    // 独立超时。旧 CLI 不支持读取主体时，保留普通模型检测结果。
    const loginGeneration = await o.loginTracker?.observe(conn, { timers: o.timers, timeoutMs: Math.min(5000, o.timeoutMs) });
    return { ...result, ...(loginGeneration && { loginGeneration }) };
  } finally {
    close();
  }
}

export async function probeCodex(o: ProbeOptions | (Partial<ProbeOptions> & Pick<ProbeOptions, "codexBinary" | "env" | "platform" | "windowsSandbox" | "logger">)): Promise<DriverProbe> {
  const opts: ProbeOptions = {
    spawn: defaultProbeSpawn,
    timeoutMs: 20_000,
    timers: { setTimeout, clearTimeout },
    ...o,
  };
  const messages: string[] = [];
  const diagnostics: RuntimeDiagnostic[] = [];
  const fail = (reason: RuntimeDiagnostic["reason"], nextAction: string) => { if (!diagnostics.length) diagnostics.push({ reason, nextAction }); };
  const programFailure = (error: unknown, fallback: RuntimeDiagnostic["reason"] = "unknown") => {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "EACCES" || code === "EPERM") fail("permission_denied", "请核对程序与 Codex 家目录的访问权限，再重新检测。");
    else if (code === "ENOENT" || code === "ENOTDIR") {
      const explicit = opts.binaryConfigured ?? /[\\/]/u.test(opts.codexBinary);
      const next = opts.platform === "win32"
        ? "请确认已安装 Codex，或在更多设置填写 codex.exe 完整路径，再重新检测。"
        : "请确认 Codex 已安装且在主控进程的 PATH 中，再重新检测。";
      fail(explicit ? "configured_path_invalid" : "not_found", explicit ? "请在更多设置核对已配置的 Codex 程序路径，再重新检测。" : next);
    } else fail(fallback, "请在终端核对 Codex 运行结果，再重新检测。");
  };
  let version: string | null = null;
  try {
    const r = await runCommand(opts, opts.codexBinary, ["--version"], opts.env);
    version = r.code === 0 ? parseVersion(r.stdout + r.stderr) : null;
    if (!version) fail("version_unreadable", "请在终端运行 codex --version，核对程序输出后重新检测。");
  } catch (e) {
    programFailure(e, "version_unreadable");
    opts.logger.warn("codex --version 失败", { error: errorMessage(e) });
  }
  const vm = versionMessage(version);
  const versionDiagnostic = diagnostics[0];
  if (version === null && versionDiagnostic) {
    const titles = { not_found: "未找到 Codex 程序", configured_path_invalid: "已配置的 Codex 程序路径失效", version_unreadable: "无法读取 Codex 版本", permission_denied: "读取 Codex 时权限不足", not_logged_in: "Codex 未登录", unknown: "Codex 检测原因未知" };
    messages.push(titles[versionDiagnostic.reason]);
  } else if (vm) messages.push(vm);

  let loggedIn: boolean | null = null;
  let loginGeneration: string | undefined;
  let models: string[] = [];
  let readiness: string | null = null;
  if (version !== null) {
    try {
      // 0.169.0 把结果写在 stderr 上：已登录时退出码为 0。
      const r = await runCommand(opts, opts.codexBinary, ["login", "status"], opts.env);
      const output = r.stdout + r.stderr;
      if (r.code === 0) loggedIn = true;
      else if (/permission denied|access denied|EACCES|EPERM|权限不足|拒绝访问/iu.test(output)) {
        fail("permission_denied", "请核对 Codex 家目录与登录状态的读取权限，再重新检测。");
        messages.push("读取 Codex 登录状态时权限不足");
      } else if (/not logged in|not authenticated|未登录|没有登录/iu.test(output)) {
        loggedIn = false;
        fail("not_logged_in", "请本人在终端运行 codex login，再重新检测。");
        messages.push("Codex 没有登录，请在终端里运行 codex login");
      } else {
        fail("unknown", "请在终端运行 codex login status，核对失败原因后重新检测。");
        messages.push("无法确认 Codex 登录状态");
      }
    } catch (e) {
      programFailure(e);
      messages.push(`读不到 Codex 的登录状态：${errorMessage(e)}`);
    }
    try {
      ({ models, readiness, loginGeneration } = await queryAppServer(opts));
    } catch (e) {
      programFailure(e);
      messages.push(`读取 Codex 模型列表失败：${errorMessage(e)}`);
    }
  }
  if (!loggedIn || !loginGeneration) opts.loginTracker?.clear();
  const diagnostic = diagnostics[0];
  return {
    ...(diagnostic ? { diagnostic, state: diagnostic.reason === "not_found" ? "not_installed" as const : diagnostic.reason === "not_logged_in" ? "needs_auth" as const : "error" as const } : {}),
    version,
    loggedIn,
    ...(loggedIn && loginGeneration && { loginGeneration }),
    models,
    windowsSandbox:
      opts.platform === "win32" ? { readiness, effective: opts.windowsSandbox, probeOk: null, probeMessage: null } : null,
    message: messages.length ? messages.join("；") : null,
    versionMessage: version === null ? null : vm,
    capabilities: {
      ...CODEX_CAPABILITIES,
      execution: {
        ...CODEX_CAPABILITIES.execution,
        hostReadOnly: version !== null && (opts.platform !== "win32" || opts.windowsSandbox !== null),
        hostWorkspaceWrite: supportsHostWorkspaceWrite(opts.platform, version, opts.windowsSandbox),
        hostFullAccess: version !== null,
      },
    },
  };
}
