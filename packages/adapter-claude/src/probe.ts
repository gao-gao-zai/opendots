// SPDX-License-Identifier: GPL-3.0-or-later
// 检测（m4-spec 5.4、5.6、7.2）：起一个短命的 runner，只发 initialize 和 probe，做完关掉标准输入让它退出。
// 进程怎么起由 deps.probeSpawn 给（后台接到进程管理器上：登记、放进容器，崩溃后重启时清理），不给时自己起一个进程组。
// deps.signal 中止时（平台退出）立刻整组结束，不等超时。probe 只读初始化结果、模型列表和账号信息，不调模型（runner 另给假密钥和不可达的地址）。
import { spawn as nodeSpawn } from "node:child_process";
import type { RuntimeStatus } from "@opendots/contracts";
import { RUNNER_ERRORS, type InitializeResult } from "@opendots/claude-runner/protocol";
import { claudeAuth, defaultProbeEnv, runnerArgs, runnerProcessEnv, type ClaudeDriverDeps, type ProbeChild, type ProbeSpawn, type Timers } from "./launch.ts";
import { RunnerClosedError, RunnerRpc, RunnerRpcError, type RunnerTransport } from "./rpc.ts";
import {
  claudeRemoteSdkMissing,
  claudeRemoteVersionProblem,
  CLAUDE_RUNNER_PROTOCOL_VERSION,
  CLAUDE_SUPPORTED_LEVELS,
  claudeCapabilities,
  claudeVersionLabel,
  claudeVersionMessage,
  claudeVersionProblem,
  errorMessage,
  silentAdapterLogger,
} from "./versions.ts";

/** 检测结果（interfaces：RuntimeStatus 去掉 probedAt）。 */
export type RuntimeProbeOutcome = Omit<RuntimeStatus, "probedAt">;

/** 检测的依赖：驱动的依赖，加上中止信号（平台退出时执行器中止动作）。 */
export type ClaudeProbeDeps = ClaudeDriverDeps & { signal?: AbortSignal };

/** 检测被中止（deps.signal）。 */
export class ClaudeProbeAbortedError extends Error {
  constructor() {
    super("检测被中止");
    this.name = "ClaudeProbeAbortedError";
  }
}

/**
 * 起检测用的 runner。POSIX 上让它自己一个进程组：超时强杀时连它起的 claude 一起杀，不留孤儿（第 15 节第 15 条）。
 * 平台自己没了时，runner 的标准输入断开，它照样关掉 query 退出。
 */
export const defaultProbeSpawn: ProbeSpawn = (command, args, opts) => {
  const group = process.platform !== "win32";
  const child = nodeSpawn(command, args, { env: opts.env, ...(opts.cwd ? { cwd: opts.cwd } : {}), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: group });
  if (!group) return child;
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    stdin: child.stdin,
    on: child.on.bind(child),
    kill: (signal?: NodeJS.Signals) => {
      try {
        if (child.pid) return process.kill(-child.pid, signal ?? "SIGTERM");
      } catch {
        // 进程组已经没了，退回只杀 runner
      }
      return child.kill(signal);
    },
  };
};

class ProbeTimeout extends Error {
  constructor(ms: number) {
    super(`检测 Claude 超时（${ms} 毫秒）`);
    this.name = "ProbeTimeout";
  }
}

function outcome(state: RuntimeProbeOutcome["state"], message: string | null, extra: Partial<RuntimeProbeOutcome> = {}): RuntimeProbeOutcome {
  return {
    state,
    version: null,
    versionMessage: null,
    models: [],
    efforts: [],
    supportedLevels: [...CLAUDE_SUPPORTED_LEVELS],
    capabilities: claudeCapabilities(),
    message,
    ...extra,
  };
}

/** ProbeChild 包成 RunnerRpc 要的样子。 */
function transportOf(child: ProbeChild, redact: ((text: string) => string) | null): RunnerTransport & { stderrText(): string } {
  const listeners: ((c: string) => void)[] = [];
  let stderr = "";
  let cut = false;
  child.stdout.on("data", (c) => {
    for (const l of listeners) l(String(c));
  });
  child.stderr.on("data", (c) => {
    const all = stderr + String(c);
    if (all.length > 4000) cut = true;
    stderr = all.slice(-4000);
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
    child.on("error", () => resolve({ code: null, signal: null }));
  });
  return {
    write: (d) => {
      child.stdin.write(d);
    },
    onStdout: (l) => listeners.push(l),
    exited,
    stderrText: () => {
      if (redact === null) return stderr.trim();
      // 要打码时：截断过的话开头那行可能只剩半个地址（`pass@host`，认不出来），整行不要
      const nl = stderr.indexOf("\n");
      const text = cut ? (nl === -1 ? "" : stderr.slice(nl + 1)) : stderr;
      return redact(text).trim();
    },
  };
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

/**
 * 检测一个 Claude 条目：SDK 装了没有、三个版本、认证、模型（m4-spec 7.2）。
 * 中止时抛 ClaudeProbeAbortedError。
 */
export async function probeClaudeRuntime(deps: ClaudeProbeDeps): Promise<RuntimeProbeOutcome> {
  // 服务器上的（m7-spec 8.2）：每次现算；连不上时 remote() 抛 MachineUnavailableError，原样往外抛（不算检测结果）
  const remote = deps.remote?.() ?? null;
  const sdkEntry = remote ? remote.sdkEntry : deps.sdkEntry;
  if (!sdkEntry) return outcome("not_installed", remote ? claudeRemoteSdkMissing(remote.machineName) : "还没有安装 Claude Agent SDK");
  const signal = deps.signal;
  if (signal?.aborted) throw new ClaudeProbeAbortedError();
  const logger = deps.logger ?? silentAdapterLogger;
  const timers: Timers = deps.timers ?? { setTimeout, clearTimeout };
  const timeoutMs = deps.probeTimeoutMs ?? 90_000;
  const auth = remote ? "subscription" : claudeAuth(deps.runtime);
  const executable = remote ? remote.executable : (deps.runtime.claude?.executable ?? null);
  const configDir = remote ? remote.configDir : auth === "subscription" ? (deps.runtime.claude?.configDir ?? null) : null;
  if (!remote && auth === "subscription" && !configDir) return outcome("needs_auth", "订阅登录的条目还没有配置目录");
  const env = deps.probeEnv ?? defaultProbeEnv();
  const remoteParams = remote ? { inheritEnv: { names: [...remote.inheritEnv.names], prefixes: [...remote.inheritEnv.prefixes] }, readUserSettings: remote.readUserSettings } : null;

  let child: ProbeChild;
  try {
    // 本机密钥绊线（8.4）：probe 的 env 经 runner 的 stdin 交给 claude，不经 proc.spawn 的检查
    if (remote) deps.checkRemoteEnv?.(env, "probe");
    child = (deps.probeSpawn ?? defaultProbeSpawn)(remote ? remote.nodePath : deps.nodePath, runnerArgs(remote ? remote.runnerEntry : deps.runnerEntry, sdkEntry), {
      env: runnerProcessEnv(env),
    });
  } catch (e) {
    return outcome("error", `起不来 claude-runner：${errorMessage(e)}`);
  }
  // 服务器上的：stderr、出错信息回本机之前去掉地址里的 user:pass@（8.2，A2 复核第 3 条）
  const redact = remote && deps.redactRemoteOutput ? deps.redactRemoteOutput : null;
  const t = transportOf(child, redact);
  const rpc = new RunnerRpc(t, {
    onNotification: (method, params) => {
      if (method === "log") logger.debug?.(`claude-runner（检测）：${(params as { message: string }).message}`);
    },
    onProtocolError: (message, detail) => logger.warn(`claude-runner（检测）：${message}`, { detail }),
  });

  let init: InitializeResult | null = null;
  const run = async (): Promise<RuntimeProbeOutcome> => {
    init = await rpc.request("initialize", { protocolVersion: CLAUDE_RUNNER_PROTOCOL_VERSION, sdkPath: sdkEntry, executable });
    const version = claudeVersionLabel(init);
    const versionMessage = claudeVersionMessage(init);
    const problem = remote ? claudeRemoteVersionProblem(init, executable, remote.machineName) : claudeVersionProblem(init, executable);
    if (problem) return outcome(problem.state, problem.message, { version, versionMessage });
    const r = await rpc.request("probe", { configDir, auth, env, ...(remoteParams ? { remote: remoteParams } : {}) });
    const efforts = EFFORT_ORDER.filter((e) => r.models.some((m) => m.efforts.includes(e)));
    const models = [...new Set(r.models.map((m) => m.id))];
    if (!r.authenticated) {
      const m = r.message ?? (auth === "api_key" ? "Claude 没有用上 API 密钥" : "订阅登录的配置目录里没有登录凭据");
      return outcome("needs_auth", [m, versionMessage].filter(Boolean).join("；"), { version, versionMessage, models, efforts });
    }
    return outcome("ready", versionMessage, { version, versionMessage, models, efforts });
  };

  let timer: unknown;
  let onAbort: (() => void) | null = null;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = timers.setTimeout(() => reject(new ProbeTimeout(timeoutMs)), timeoutMs);
    });
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        killGroup(child);
        reject(new ClaudeProbeAbortedError());
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
    const p = run();
    p.catch(() => {});
    return await Promise.race([p, timeout, aborted]);
  } catch (e) {
    if (e instanceof ClaudeProbeAbortedError) throw e;
    const stderr = t.stderrText();
    const red = redact ?? ((m: string) => m);
    const withStderr = (m: string) => (stderr ? `${red(m)}\n${stderr.slice(-1500)}` : red(m));
    if (e instanceof RunnerRpcError) {
      if (e.code === RUNNER_ERRORS.sdkNotFound) return outcome("not_installed", remote ? red(`${e.message}。${claudeRemoteSdkMissing(remote.machineName)}`) : `${e.message}。请重新安装 Claude Agent SDK`);
      if (e.code === RUNNER_ERRORS.sdkLoadFailed) return outcome("error", red(`${e.message}。请重新安装 Claude Agent SDK`));
      const i = init as InitializeResult | null;
      return outcome("error", withStderr(e.message), i ? { version: claudeVersionLabel(i), versionMessage: claudeVersionMessage(i) } : {});
    }
    if (e instanceof RunnerClosedError) return outcome("error", withStderr("claude-runner 提前退出"));
    return outcome("error", withStderr(errorMessage(e)));
  } finally {
    if (timer !== undefined) timers.clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    // 中止时已经整组结束了，不再等宽限期
    if (!signal?.aborted) await shutdown(child, t.exited, timers);
  }
}

function killGroup(child: ProbeChild): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // 组里已经没有进程
  }
}

/** 结束检测的 runner 时等它自己退出的宽限期。 */
const PROBE_KILL_GRACE_MS = 5000;

/**
 * 关掉标准输入让 runner 自己退出。SDK 关 query 时只给 claude 发 SIGTERM，不理 SIGTERM 的 claude 会留下来
 * （第 15 节第 15 条），所以：
 * - runner 自己退了就先返回，同时整组补一个 SIGKILL：领头的 runner 没了，组里剩下的已经没人管；
 * - 宽限期一到，不管 runner 退没退，整组再补一个 SIGKILL（不在了就算了）。
 */
async function shutdown(child: ProbeChild, exited: Promise<unknown>, timers: Timers): Promise<void> {
  try {
    child.stdin.end();
  } catch {
    // 已经关了
  }
  const late = new Promise<"late">((r) => {
    timers.setTimeout(() => r("late"), PROBE_KILL_GRACE_MS);
  });
  void late.then(() => killGroup(child));
  const r = await Promise.race([exited.then(() => "done" as const), late]);
  if (r === "done") killGroup(child);
}
