// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目的检测和安装（m4-spec 第 7 节、4.7、5.2，13.1）：runtime.probe、runtime.install 两个动作的执行。
// 动作按条目排队（队列键 runtime:<编号>），同一个条目同时只跑一个。检测不调模型；安装只在你点按钮后跑。
// 结果作为 runtime.probe_result、runtime.install_result 命令提交，判断都在决策函数里。
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { RuntimeLaunch, type AgentRuntime, type DriverProbe, type EffectBody, type RuntimeStatus } from "@opendots/contracts";
import type { AcpDriverDeps, AntigravityProbeDeps, BuiltinProbeDeps, ClaudeDriverDeps, NpmCommand, RuntimeBindings, RuntimeProbeOutcome, SpawnInstall } from "../runtimes/bindings.ts";
import { probeBuiltinRuntime } from "../builtin/driver.ts";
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
  /**
   * 里程碑 7（m7-spec 3.2）：服务器上的条目（machineId 不为 null）的检测，经助手。连不上、途中断了抛 MachineUnavailableError：
   * 不提交结果（上一次的状态留着），执行器重排、不算尝试次数，连上时提前。不给时报检测失败。
   */
  probeRemote?: (runtime: AgentRuntime, signal: AbortSignal | undefined) => Promise<RuntimeProbeOutcome>;
  claudeDeps: (runtime: AgentRuntime) => ClaudeDriverDeps;
  acpDeps: (runtime: AgentRuntime) => AcpDriverDeps;
  builtinDeps?: (runtime: AgentRuntime) => BuiltinProbeDeps;
  antigravityDeps?: (runtime: AgentRuntime) => AntigravityProbeDeps;
  npm: () => NpmCommand;
  fetch: typeof globalThis.fetch;
  spawnInstall: SpawnInstall;
  /** Claude SDK 装好了（入口文件变了，驱动要重建）。 */
  onClaudeSdkInstalled?: (sdkEntry: string) => void;
  /** 每次安装的结果（只在内存里，GET /runtimes/:id/install 读）：带 needsChecksumConfirm，网页据此请你确认（m4-spec 4.7）。 */
  onInstallResult?: (runtimeId: string, outcome: RuntimeInstallOutcome) => void;
  logger?: { info(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
  /** 装包的命令跑在什么环境里（spawnInstall 给的那份，不含每次另加的）：只用来看设没设代理，只记变量名（m6-spec 4.6）。 */
  installEnv?: () => Readonly<Record<string, string | undefined>>;
}

/** 最近一次安装的结果（GET /runtimes/:id/install）。 */
export interface RuntimeInstallOutcome {
  ok: boolean;
  message: string | null;
  /** 注册表的二进制包没有 sha256：要你在网页上确认一次，再带 confirmNoChecksum 重新安装（D-271）。 */
  needsChecksumConfirm: boolean;
  finishedAt: string;
}

/** 动作被中止（平台退出）：不提交结果，执行器把它留到下次启动（executor 的 stop({ abort: true })）。 */
export class RuntimeEffectAborted extends Error {
  constructor(what: string) {
    super(`${what}被中止（平台在退出）`);
    this.name = "RuntimeEffectAborted";
  }
}

/**
 * 等 p，中止信号一来就不等了（检测的函数可能不理信号，比如测试里换上的假检测）：app.stop 不用等检测自己超时。
 * p 后来的结果、错误都吞掉。
 */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined, what: string): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RuntimeEffectAborted(what));
    if (signal.aborted) {
      p.catch(() => {});
      return onAbort();
    }
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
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
    ...(prev?.antigravitySandbox !== undefined ? { antigravitySandbox: prev.antigravitySandbox } : {}),
  };
}

/** Codex 的检测结果换成条目的状态（m4-spec 7.2：Codex 不变，状态由后台按版本、登录推）。 */
export function codexRuntimeStatus(p: DriverProbe, capabilities: RuntimeStatus["capabilities"]): RuntimeProbeOutcome {
  const state = p.state ?? (p.version === null ? "not_installed" : p.loggedIn === false ? "needs_auth" : "ready");
  return {
    state,
    version: p.version,
    ...(p.diagnostic ? { diagnostic: p.diagnostic } : {}),
    ...(state === "ready" && p.loggedIn && p.loginGeneration ? { loginGeneration: p.loginGeneration } : {}),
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

/** npm 的缓存目录（m6-spec 4.6）：放在数据目录里，不再用 %LocalAppData%\npm-cache、~/.npm。 */
export function npmCacheDir(dataDir: string): string {
  return join(dataDir, "npm-cache");
}

/** 给 npm 加上 --cache（npm 的配置参数放在子命令前面也认）。 */
export function withNpmCache(npm: NpmCommand, cacheDir: string): NpmCommand {
  return { command: npm.command, args: [...npm.args, "--cache", cacheDir] };
}

/** 这一次调用是不是在跑 npm（命令一样、参数以 npm 自己的参数开头）。 */
function isNpmCall(npm: NpmCommand, command: string, args: readonly string[]): boolean {
  return command === npm.command && npm.args.every((a, i) => args[i] === a);
}

const PROXY_VARS = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"];

/** 环境里设了哪些代理变量（只要名字，值里可能带账号口令）。 */
export function proxyVarsSet(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env)
    .filter((k) => PROXY_VARS.includes(k.toUpperCase()) && (env[k] ?? "").trim() !== "")
    .sort();
}

/**
 * npm 的源进日志、安装失败的结果之前去掉用户名、口令和查询串（审查 R4）：源的网址里可以写
 * `https://user:token@host/path?token=…`。保留协议、主机、端口、路径。不是网址的照同样的规则去掉 `//…@` 和 `?`、`#` 以后的部分。
 */
export function registryForLog(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return raw.replace(/\/\/[^/\s]*@/, "//").replace(/[?#].*$/, "");
  }
}

/**
 * 装包前先问一次 npm 用的源（m6-spec 4.6）：`npm config get registry`，和接下来装包用同样的命令、环境、缓存参数。
 * 返回记进日志、安装进度（失败时附在结果里）的一行：源和设没设代理。查不到也不挡安装。
 */
async function npmRegistryNote(
  npm: NpmCommand,
  spawnInstall: SpawnInstall,
  o: Parameters<SpawnInstall>[2],
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  let registry: string;
  try {
    const r = await spawnInstall(npm.command, [...npm.args, "config", "get", "registry"], {
      cwd: o.cwd,
      ...(o.env ? { env: o.env } : {}),
      timeoutMs: 60_000,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    const out = r.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "");
    registry = r.code === 0 && out.length > 0 ? registryForLog(out[out.length - 1]!) : `读不出来（npm 退出码 ${String(r.code)}）`;
  } catch (e) {
    registry = `读不出来（${errText(e)}）`;
  }
  const proxies = proxyVarsSet({ ...env, ...o.env });
  return `npm 的源：${registry}；代理：${proxies.length > 0 ? `设了 ${proxies.join("、")}` : "没有设"}`;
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

  /**
   * 检测一个 Claude 或 ACP 条目。检测进程经进程管理器起（acpDeps、claudeDeps 里的 probeSpawn，第 15 节第 15 条）；
   * ACP 的另给一个用完就删的临时目录（在 `<临时目录>/runs` 下，崩溃留下的启动时整个删掉）。
   * 中止信号一来就不等了（平台退出），检测函数收到同一个信号，自己结束检测进程。
   */
  const probeExternal = async (rt: AgentRuntime, effectId: string, signal: AbortSignal | undefined): Promise<RuntimeProbeOutcome> => {
    try {
      if (rt.kind === "claude") return await untilAborted(bindings.probeClaudeRuntime({ ...deps.claudeDeps(rt), ...(signal ? { signal } : {}) }), signal, "检测");
      if (rt.kind === "builtin") {
        const probeFn = bindings.probeBuiltinRuntime ?? probeBuiltinRuntime;
        const bDeps = deps.builtinDeps ? deps.builtinDeps(rt) : { runtime: rt, paths };
        return await untilAborted(probeFn({ ...bDeps, ...(signal ? { signal } : {}) }), signal, "检测");
      }
      const tmpRoot = join(paths.tmpDir, "runs", tmpName(`runtime-probe:${rt.id}:${effectId}`));
      await ensureDir(tmpRoot);
      try {
        if (rt.kind === "antigravity") {
          const base = deps.antigravityDeps?.(rt) ?? { runtime: rt };
          return await untilAborted(bindings.probeAntigravityRuntime({ ...base, tmpRoot, ...(signal ? { signal } : {}) }), signal, "检测");
        }
        return await untilAborted(bindings.probeAcpRuntime({ ...deps.acpDeps(rt), tmpRoot, ...(signal ? { signal } : {}) }), signal, "检测");
      } finally {
        await removeDir(tmpRoot).catch(() => {});
      }
    } catch (e) {
      if (signal?.aborted) throw e instanceof RuntimeEffectAborted ? e : new RuntimeEffectAborted("检测");
      return probeFailureStatus(rt.status, `检测失败：${errText(e)}`);
    }
  };

  const probe = async (runtimeId: string, effectId: string, signal?: AbortSignal): Promise<void> => {
    const rt = store.get("agentRuntimes", runtimeId);
    // 条目在排队期间删掉了：没有要检测的
    if (!rt) return;
    if (rt.machineId) {
      const outcome = deps.probeRemote
        ? await untilAborted(deps.probeRemote(rt, signal), signal, "检测")
        : probeFailureStatus(rt.status, "平台没有接上服务器上的智能体");
      if (signal?.aborted) throw new RuntimeEffectAborted("检测");
      await submitProbeResult(runtimeId, outcome, `cmd:rtprobe:${effectId}`);
      return;
    }
    if (rt.kind === "codex") return deps.probeCodex();
    const outcome = await probeExternal(rt, effectId, signal);
    if (signal?.aborted) throw new RuntimeEffectAborted("检测");
    await submitProbeResult(runtimeId, outcome, `cmd:rtprobe:${effectId}`);
  };

  return {
    "runtime.probe": async (e, ctx) => {
      const { effectId, body } = e as ProbeEffect;
      await probe(body.payload.runtimeId, effectId, ctx.signal);
      return {};
    },

    "runtime.install": async (e, ctx) => {
      const { effectId, body } = e as InstallEffect;
      const p = body.payload;
      const rt = store.get("agentRuntimes", p.runtimeId);
      if (!rt) return {};
      const log = (line: string) => deps.logger?.info(`[安装 ${rt.name}] ${line}`);
      // npm 的缓存放进数据目录（m6-spec 4.6）；第一次真的跑 npm 之前先问一次它用的源（注册表的二进制包、uv 装的不跑 npm，也不问）
      const npm = withNpmCache(deps.npm(), npmCacheDir(paths.dataDir));
      const registry: { note: string | null } = { note: null };
      const spawnRaw: SpawnInstall = (command, args, o) => deps.spawnInstall(command, args, { ...o, signal: o.signal ?? ctx.signal });
      const spawnInstall: SpawnInstall = async (command, args, o) => {
        if (registry.note === null && isNpmCall(npm, command, args)) {
          registry.note = await npmRegistryNote(npm, spawnRaw, o, deps.installEnv?.() ?? {});
          log(registry.note);
        }
        return spawnRaw(command, args, o);
      };
      let ok = false;
      let needsChecksumConfirm = false;
      let message: string | null = null;
      let launch: RuntimeLaunch | null = null;
      try {
        if (rt.kind === "claude") {
          const r = await bindings.installClaudeSdk(rt, { dataDir: paths.dataDir, npm, spawnInstall, log });
          ok = r.ok;
          message = r.message;
          if (r.ok && r.sdkEntry) deps.onClaudeSdkInstalled?.(r.sdkEntry);
        } else if (rt.kind === "acp") {
          const r = await bindings.installAcpRuntime(rt, { dataDir: paths.dataDir, npm, fetch: deps.fetch, spawnInstall, log, confirmNoChecksum: p.confirmNoChecksum });
          ok = r.ok;
          message = r.message;
          needsChecksumConfirm = !r.ok && r.needsChecksumConfirm === true;
          // 装好的入口换进启动命令，其余的照旧（m4-spec 4.7）
          if (r.ok && r.launch) launch = RuntimeLaunch.parse({ ...rt.launch, ...r.launch });
        } else if (rt.kind === "builtin") {
          message = "内置轻量助手随 OpenDots 自带，不用安装";
        } else if (rt.kind === "antigravity") {
          message = "Antigravity CLI 请使用官方安装脚本安装，平台不代装";
        } else {
          message = "Codex 不经 OpenDots 安装，请照说明自己装";
        }
      } catch (err) {
        ok = false;
        message = `安装失败：${errText(err)}`;
      }
      // 装失败了，把 npm 的源和代理附在结果里（网页上看得到），方便查镜像、代理不生效
      if (!ok && registry.note !== null) message = message ? `${message}\n${registry.note}` : registry.note;
      const r = await sink.submit({
        commandId: `cmd:rtinstall:${effectId}`,
        actor: "runtime",
        issuedAt: clock.now(),
        body: { type: "runtime.install_result", payload: { runtimeId: rt.id, ok, message, launch } },
      });
      if (r.status === "rejected") deps.logger?.warn("安装结果被拒绝", { runtimeId: rt.id, message: r.message });
      deps.onInstallResult?.(rt.id, { ok, message, needsChecksumConfirm, finishedAt: clock.now() });
      // 装完接着检测（m4-spec 13.1）：按提交后的条目（启动命令可能换了）。
      if (ok) await probe(rt.id, `${effectId}:after-install`, ctx.signal);
      return {};
    },
  };
}
