// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目的检测和安装（m4-spec 第 7 节、4.7、5.2，13.1）：runtime.probe、runtime.install 两个动作的执行。
// 动作按条目排队（队列键 runtime:<编号>），同一个条目同时只跑一个。检测不调模型；安装只在你点按钮后跑。
// 结果作为 runtime.probe_result、runtime.install_result 命令提交，判断都在决策函数里。
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { RuntimeLaunch, type AgentRuntime, type DriverProbe, type EffectBody, type RuntimeStatus } from "@opendots/contracts";
import type { AcpDriverDeps, ClaudeDriverDeps, NpmCommand, RuntimeBindings, RuntimeProbeOutcome, SpawnInstall } from "../runtimes/bindings.ts";
import { ensureDir, removeDir, tmpName } from "../runtime/tmp.ts";
import type { Clock, CommandSink, EffectHandlers, Paths, ReadStore } from "../types.ts";

export interface RuntimeEffectDeps {
  store: ReadStore;
  sink: CommandSink;
  clock: Clock;
  paths: Paths;
  bindings: RuntimeBindings;
  /** Codex 的检测：和以前一样（提交 system.status，也提交 rt:codex 的 runtime.probe_result）。 */
  probeCodex: () => Promise<void>;
  claudeDeps: (runtime: AgentRuntime) => ClaudeDriverDeps;
  acpDeps: (runtime: AgentRuntime) => AcpDriverDeps;
  npm: () => NpmCommand;
  fetch: typeof globalThis.fetch;
  spawnInstall: SpawnInstall;
  /** Claude SDK 装好了（入口文件变了，驱动要重建）。 */
  onClaudeSdkInstalled?: (sdkEntry: string) => void;
  /** 每次安装的结果（只在内存里，GET /runtimes/:id/install 读）：带 needsChecksumConfirm，网页据此请你确认（m4-spec 4.7）。 */
  onInstallResult?: (runtimeId: string, outcome: RuntimeInstallOutcome) => void;
  logger?: { info(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

/** 最近一次安装的结果（GET /runtimes/:id/install）。 */
export interface RuntimeInstallOutcome {
  ok: boolean;
  message: string | null;
  /** 注册表的二进制包没有 sha256：要你在网页上确认一次，再带 confirmNoChecksum 重新安装（D-271）。 */
  needsChecksumConfirm: boolean;
  finishedAt: string;
}

/** 检测失败时的结果：不拿 null 冲掉上一次检测出的版本、模型和能力，只把状态标成 error 并写明原因。 */
export function probeFailureStatus(prev: RuntimeStatus | null | undefined, message: string): RuntimeProbeOutcome {
  return {
    version: prev?.version ?? null,
    versionMessage: prev?.versionMessage ?? null,
    models: prev?.models ?? [],
    efforts: prev?.efforts ?? [],
    supportedLevels: prev?.supportedLevels ?? [],
    capabilities: prev?.capabilities ?? null,
    state: "error",
    message,
  };
}

/** Codex 的检测结果换成条目的状态（m4-spec 7.2：Codex 不变，状态由后台按版本、登录推）。 */
export function codexRuntimeStatus(p: DriverProbe, capabilities: RuntimeStatus["capabilities"]): RuntimeProbeOutcome {
  const state = p.state ?? (p.version === null ? "not_installed" : p.loggedIn === false ? "needs_auth" : "ready");
  return {
    state,
    version: p.version,
    versionMessage: p.versionMessage ?? null,
    models: p.models,
    efforts: p.efforts ?? [],
    supportedLevels: p.supportedLevels ?? ["read_only", "workspace_write", "full_access"],
    capabilities: p.capabilities ?? capabilities,
    message: p.message,
  };
}

/**
 * 跑 npm 用平台自己的 node 带的 npm（node 旁边的 npm-cli.js），找不到再用 PATH 里的 npm。
 * Windows 的 node 目录下是 node_modules/npm，别的系统是 ../lib/node_modules/npm。
 */
export function defaultNpmCommand(execPath: string = process.execPath, platform: NodeJS.Platform = process.platform): NpmCommand {
  const base = dirname(execPath);
  const cli = platform === "win32" ? join(base, "node_modules", "npm", "bin", "npm-cli.js") : join(base, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(cli) ? { command: execPath, args: [cli] } : { command: platform === "win32" ? "npm.cmd" : "npm", args: [] };
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message || e.name : String(e);
}

type ProbeEffect = { effectId: string; body: Extract<EffectBody, { type: "runtime.probe" }> };
type InstallEffect = { effectId: string; body: Extract<EffectBody, { type: "runtime.install" }> };

export function createRuntimeEffectHandlers(deps: RuntimeEffectDeps): Pick<EffectHandlers, "runtime.probe" | "runtime.install"> {
  const { store, sink, clock, paths, bindings } = deps;

  const submitProbeResult = async (runtimeId: string, outcome: RuntimeProbeOutcome, commandId: string) => {
    const r = await sink.submit({
      commandId,
      actor: "runtime",
      issuedAt: clock.now(),
      body: { type: "runtime.probe_result", payload: { runtimeId, status: { ...outcome, probedAt: clock.now() }, reason: "probe" } },
    });
    if (r.status === "rejected") deps.logger?.warn("检测结果被拒绝", { runtimeId, message: r.message });
  };

  /** 检测一个 Claude 或 ACP 条目。ACP 的检测另起一个短命的智能体进程，给它一个用完就删的临时目录。 */
  const probeExternal = async (rt: AgentRuntime, effectId: string): Promise<RuntimeProbeOutcome> => {
    try {
      if (rt.kind === "claude") return await bindings.probeClaudeRuntime(deps.claudeDeps(rt));
      const tmpRoot = join(paths.tmpDir, "runs", tmpName(`runtime-probe:${rt.id}:${effectId}`));
      await ensureDir(tmpRoot);
      try {
        return await bindings.probeAcpRuntime({ ...deps.acpDeps(rt), tmpRoot });
      } finally {
        await removeDir(tmpRoot).catch(() => {});
      }
    } catch (e) {
      return probeFailureStatus(rt.status, `检测失败：${errText(e)}`);
    }
  };

  const probe = async (runtimeId: string, effectId: string): Promise<void> => {
    const rt = store.get("agentRuntimes", runtimeId);
    // 条目在排队期间删掉了：没有要检测的
    if (!rt) return;
    if (rt.kind === "codex") return deps.probeCodex();
    await submitProbeResult(runtimeId, await probeExternal(rt, effectId), `cmd:rtprobe:${effectId}`);
  };

  return {
    "runtime.probe": async (e) => {
      const { effectId, body } = e as ProbeEffect;
      await probe(body.payload.runtimeId, effectId);
      return {};
    },

    "runtime.install": async (e, ctx) => {
      const { effectId, body } = e as InstallEffect;
      const p = body.payload;
      const rt = store.get("agentRuntimes", p.runtimeId);
      if (!rt) return {};
      const log = (line: string) => deps.logger?.info(`[安装 ${rt.name}] ${line}`);
      const spawnInstall: SpawnInstall = (command, args, o) => deps.spawnInstall(command, args, { ...o, signal: o.signal ?? ctx.signal });
      let ok = false;
      let needsChecksumConfirm = false;
      let message: string | null = null;
      let launch: RuntimeLaunch | null = null;
      try {
        if (rt.kind === "claude") {
          const r = await bindings.installClaudeSdk(rt, { dataDir: paths.dataDir, npm: deps.npm(), spawnInstall, log });
          ok = r.ok;
          message = r.message;
          if (r.ok && r.sdkEntry) deps.onClaudeSdkInstalled?.(r.sdkEntry);
        } else if (rt.kind === "acp") {
          const r = await bindings.installAcpRuntime(rt, { dataDir: paths.dataDir, npm: deps.npm(), fetch: deps.fetch, spawnInstall, log, confirmNoChecksum: p.confirmNoChecksum });
          ok = r.ok;
          message = r.message;
          needsChecksumConfirm = !r.ok && r.needsChecksumConfirm === true;
          // 装好的入口换进启动命令，其余的照旧（m4-spec 4.7）
          if (r.ok && r.launch) launch = RuntimeLaunch.parse({ ...rt.launch, ...r.launch });
        } else {
          message = "Codex 不经 OpenDots 安装，请照说明自己装";
        }
      } catch (err) {
        ok = false;
        message = `安装失败：${errText(err)}`;
      }
      const r = await sink.submit({
        commandId: `cmd:rtinstall:${effectId}`,
        actor: "runtime",
        issuedAt: clock.now(),
        body: { type: "runtime.install_result", payload: { runtimeId: rt.id, ok, message, launch } },
      });
      if (r.status === "rejected") deps.logger?.warn("安装结果被拒绝", { runtimeId: rt.id, message: r.message });
      deps.onInstallResult?.(rt.id, { ok, message, needsChecksumConfirm, finishedAt: clock.now() });
      // 装完接着检测（m4-spec 13.1）：按提交后的条目（启动命令可能换了）。
      if (ok) await probe(rt.id, `${effectId}:after-install`);
      return {};
    },
  };
}
