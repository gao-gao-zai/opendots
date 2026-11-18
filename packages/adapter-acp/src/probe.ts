// SPDX-License-Identifier: GPL-3.0-or-later
// ACP 条目的检测（m4-spec 7.2、4.8）：协议版本、能力（6.1）、版本；内置 dsh 另跑 `dsh --version`，
// 再在临时目录、临时 DSH_HOME 里开一个会话读模型列表，读完连目录一起删掉。检测不调模型：
// 给 dsh 的是假密钥和一个连不上的地址（fetch 禁用的 9 号端口，dsh 只对官方地址拉模型列表）。
// 进程怎么起由调用方给（probeSpawn：后台接到进程管理器上，登记、放进容器，崩溃后重启时清理）；不给时自己起，
// 单独一个进程组。各步有超时；deps.signal 中止时（平台退出）立刻结束进程，不等超时。
import { spawn as nodeSpawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentRuntime, ProcessManager, RuntimeStatus } from "@opendots/contracts";
import { acpSupportedLevels, capabilitiesFromInitialize } from "./capabilities.ts";
import { DSH_PATCH_FILE, DSH_TESTED_VERSION, dshPatchYaml, dshPermissionMode, isDshRuntime } from "./dsh.ts";
import { AcpProtocolVersionError, describeError } from "./errors.ts";
import { resolveCommand } from "./launch.ts";
import { errorMessage, silentAdapterLogger, type AdapterLogger } from "./logger.ts";
import { AcpSession } from "./session.ts";
import { findCategory, selectOptions } from "./translate.ts";
import type { AcpIo } from "./wire.ts";

/** 检测结果（条目的 status 去掉检测时间）。 */
export type RuntimeProbeOutcome = Omit<RuntimeStatus, "probedAt">;

interface Readableish {
  on(event: "data", cb: (chunk: Buffer | string) => void): unknown;
}

/** 检测用的子进程接口（node:child_process 的子集，测试里换成假的）。 */
export interface ProbeChild {
  stdout: Readableish;
  stderr: Readableish;
  stdin: { write(data: string): unknown; end(): unknown };
  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", cb: (err: Error & { code?: string }) => void): unknown;
  /** 结束它（默认的实现结束整个进程组）。 */
  kill(signal?: NodeJS.Signals): unknown;
}

export type ProbeSpawn = (command: string, args: string[], opts: { env: Record<string, string>; cwd: string }) => ProbeChild;

/** 默认：单独一个进程组（Windows 除外），结束时整组结束，不留孤儿（第 15 节第 15 条）。 */
export const defaultProbeSpawn: ProbeSpawn = (command, args, opts) => {
  const group = process.platform !== "win32";
  const child = nodeSpawn(command, args, { env: opts.env, cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: group });
  child.stdin.on("error", () => {});
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    stdin: child.stdin,
    on: (event: "exit" | "error", cb: (...a: never[]) => void) => child.on(event, cb as (...a: unknown[]) => void),
    kill: (signal: NodeJS.Signals = "SIGTERM") => {
      try {
        if (group && child.pid !== undefined) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // 已经结束
      }
    },
  } as ProbeChild;
};

/** 检测的依赖（AcpDriverDeps 的子集加上检测自己的）。 */
export interface AcpProbeDeps {
  runtime: AgentRuntime;
  /** 临时目录的根；检测在它下面建 `acp-probe-*`，结束时删掉。 */
  tmpRoot: string;
  processes?: ProcessManager;
  logger?: AdapterLogger;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  /** 检测进程的环境变量（后台按白名单拼好的）；不给就从当前进程取最少的几项。 */
  probeEnv?: Record<string, string>;
  probeSpawn?: ProbeSpawn;
  /** 跑 JS 入口用的 node，默认当前的 node。 */
  nodePath?: string;
  /** 每一步的超时，默认 60 秒（dsh 冷启动约 8 秒）。 */
  probeTimeoutMs?: number;
  /** 中止检测（平台退出时执行器中止动作）：结束检测进程，不等超时。 */
  signal?: AbortSignal;
}

/** 检测进程默认带的环境变量：只有这几项，没有密钥和代理设置（m4-spec 9.3）。 */
const PROBE_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "USER", "LOGNAME", "SystemRoot", "windir", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"];

export function defaultProbeEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PROBE_ENV_KEYS) if (typeof src[k] === "string") env[k] = src[k];
  env.NO_PROXY = "127.0.0.1,localhost,::1";
  env.no_proxy = env.NO_PROXY;
  return env;
}

export function parseVersion(text: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/.exec(text);
  return m?.[1] ?? null;
}

/** 按 semver 比较（含预发布号）：负数表示 a 较低。 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [main = "", pre = ""] = v.split("+")[0]!.split(/-(.*)/s);
    return { nums: main.split(".").map((x) => Number.parseInt(x, 10) || 0), pre: pre === "" ? [] : pre.split(".") };
  };
  const A = split(a);
  const B = split(b);
  for (let i = 0; i < 3; i++) {
    const d = (A.nums[i] ?? 0) - (B.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (A.pre.length === 0 || B.pre.length === 0) return (A.pre.length === 0 ? 1 : 0) - (B.pre.length === 0 ? 1 : 0);
  for (let i = 0; i < Math.max(A.pre.length, B.pre.length); i++) {
    const x = A.pre[i];
    const y = B.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx - ny;
    } else if (nx !== null) return -1;
    else if (ny !== null) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function dshVersionMessage(version: string): string | null {
  const c = compareVersions(version, DSH_TESTED_VERSION);
  if (c < 0) return `DeepSeek Harness ${version} 低于测试过的 ${DSH_TESTED_VERSION}，建议升级`;
  if (c > 0) return `DeepSeek Harness ${version} 高于测试过的 ${DSH_TESTED_VERSION}，建议先跑一遍回放测试（D-142）`;
  return null;
}

/** 注册表来的、本地命令的条目没有测试过的版本（m4-spec 7.2）。 */
export const UNTESTED_AGENT_MESSAGE = "这个智能体没有在 OpenDots 里测试过";

/** 把检测用的子进程包装成 AcpIo；记下启动错误。 */
export function probeIo(child: ProbeChild): AcpIo & { spawnError(): (Error & { code?: string }) | null; stderrText(): string } {
  const decOut = new TextDecoder();
  const decErr = new TextDecoder();
  let spawnError: (Error & { code?: string }) | null = null;
  let stderr = "";
  const stdoutL: ((c: string) => void)[] = [];
  const stderrL: ((c: string) => void)[] = [];
  child.stdout.on("data", (c) => {
    const s = typeof c === "string" ? c : decOut.decode(c, { stream: true });
    for (const l of stdoutL) l(s);
  });
  child.stderr.on("data", (c) => {
    const s = typeof c === "string" ? c : decErr.decode(c, { stream: true });
    stderr = (stderr + s).slice(-4000);
    for (const l of stderrL) l(s);
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
    child.on("error", (err) => {
      spawnError = err;
      resolve({ code: null, signal: null });
    });
  });
  let stdinClosed = false;
  return {
    write: (d) => {
      if (!stdinClosed) child.stdin.write(d);
    },
    closeStdin: () => {
      if (stdinClosed) return;
      stdinClosed = true;
      try {
        child.stdin.end();
      } catch {
        // 已经关了
      }
    },
    onStdout: (l) => void stdoutL.push(l),
    onStderr: (l) => void stderrL.push(l),
    exited,
    spawnError: () => spawnError,
    stderrText: () => stderr.trim(),
  };
}

class ProbeTimeout extends Error {
  constructor(what: string, ms: number) {
    super(`${what}超时（${ms} 毫秒）`);
    this.name = "ProbeTimeout";
  }
}

/** 检测被中止（deps.signal）。 */
export class ProbeAbortedError extends Error {
  constructor() {
    super("检测被中止");
    this.name = "ProbeAbortedError";
  }
}

function withTimeout<T>(timers: NonNullable<AcpProbeDeps["timers"]>, ms: number, what: string, p: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      timers.clearTimeout(t);
      reject(new ProbeAbortedError());
    };
    const t = timers.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      reject(new ProbeTimeout(what, ms));
    }, ms);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        timers.clearTimeout(t);
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        timers.clearTimeout(t);
        signal?.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** 结束检测进程：先关标准输入，等一会儿还在就结束整组。 */
/** 结束检测进程时给 SIGTERM 的宽限期。 */
const PROBE_KILL_GRACE_MS = 3_000;

/**
 * 结束检测进程：关标准输入，整组发 SIGTERM；宽限期一到，不管领头的进程退没退，整组再补一个 SIGKILL
 * （组里可能有不理 SIGTERM 的子进程，第 15 节第 15 条）。领头的提前退了就先返回，SIGKILL 照样按时发。
 */
async function stopProbe(child: ProbeChild, io: AcpIo, timers: NonNullable<AcpProbeDeps["timers"]>): Promise<void> {
  io.closeStdin();
  child.kill("SIGTERM");
  const late = new Promise<"late">((resolve) => {
    timers.setTimeout(() => resolve("late"), PROBE_KILL_GRACE_MS);
  });
  // kill 自己忽略 ESRCH（组里已经没有进程）。
  void late.then(() => child.kill("SIGKILL"));
  await Promise.race([io.exited, late]);
}

function isNotFound(e: (Error & { code?: string }) | null): boolean {
  return e !== null && (e.code === "ENOENT" || e.code === "EACCES" || e.code === "ENOTDIR");
}

/** 检测一个 ACP 条目（m4-spec 7.2）。不调模型，不碰真实的 HOME 以外的东西，临时目录检测完删掉。 */
export async function probeAcpRuntime(deps: AcpProbeDeps): Promise<RuntimeProbeOutcome> {
  const { runtime } = deps;
  const logger = deps.logger ?? silentAdapterLogger;
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const spawn = deps.probeSpawn ?? defaultProbeSpawn;
  const nodePath = deps.nodePath ?? process.execPath;
  const timeoutMs = deps.probeTimeoutMs ?? 60_000;
  const isDsh = isDshRuntime(runtime);
  const signal = deps.signal;
  const out: RuntimeProbeOutcome = {
    state: "unknown",
    version: null,
    versionMessage: null,
    models: [],
    efforts: [],
    supportedLevels: acpSupportedLevels(runtime),
    capabilities: null,
    message: null,
  };
  const launch = runtime.launch;
  if (!launch || launch.command.trim() === "") return { ...out, state: "not_installed", message: "这个 ACP 条目没有填启动命令" };
  const name = isDsh ? "DeepSeek Harness" : runtime.name;
  const notFound = (e: Error) => ({
    ...out,
    state: "not_installed" as const,
    message: isDsh
      ? `找不到 DeepSeek Harness（${launch.command}）：在设置里安装它，或者把命令改成本机的 dsh。${e.message}`
      : `找不到智能体程序 ${launch.command}：${e.message}`,
  });

  if (signal?.aborted) throw new ProbeAbortedError();
  const dir = await mkdtemp(join(deps.tmpRoot || tmpdir(), "acp-probe-"));
  // 中止时立刻结束正在跑的检测进程（整组），后面的等待都以 ProbeAbortedError 结束
  let running: ProbeChild | null = null;
  const onAbort = () => running?.kill("SIGKILL");
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const baseEnv = { ...(deps.probeEnv ?? defaultProbeEnv()) };
    // 和开会话一样：只有 dsh 不给 TMPDIR（D-275）。
    if (isDsh) delete baseEnv.TMPDIR;

    // 1. dsh 的版本用 `dsh --version`（initialize 里的 agentInfo.version 写死成 0.0.1，m4-spec 4.8）。
    if (isDsh) {
      const cmd = resolveCommand(launch.command, ["--version"], nodePath);
      const child = spawn(cmd.command, cmd.args, { env: baseEnv, cwd: dir });
      running = child;
      const io = probeIo(child);
      let stdout = "";
      io.onStdout((c) => (stdout += c));
      io.closeStdin();
      let r: { code: number | null; signal: string | null };
      try {
        r = await withTimeout(timers, timeoutMs, "dsh --version ", io.exited, signal);
      } catch (e) {
        child.kill("SIGKILL");
        if (e instanceof ProbeAbortedError) throw e;
        return { ...out, state: "error", message: `读 DeepSeek Harness 的版本失败：${errorMessage(e)}` };
      }
      // 领头的进程退了，组里留下的（如果有）一并结束，不留孤儿。
      child.kill("SIGKILL");
      const se = io.spawnError();
      if (isNotFound(se)) return notFound(se!);
      if (se) return { ...out, state: "error", message: `启动 DeepSeek Harness 失败：${se.message}` };
      if (r.code !== 0) return { ...out, state: "error", message: `dsh --version 失败（退出码 ${String(r.code)}）：${io.stderrText()}` };
      out.version = parseVersion(stdout);
      if (out.version === null) return { ...out, state: "error", message: `读不懂 dsh --version 的输出：${stdout.trim().slice(0, 200)}` };
      out.versionMessage = dshVersionMessage(out.version);
    }

    // 2. initialize（加上 dsh 的一次性会话）：在临时目录里，dsh 用临时的 DSH_HOME。
    const home = join(dir, "home");
    const ws = join(dir, "workspace");
    const launchDir = join(dir, "launch");
    await Promise.all([mkdir(home, { recursive: true }), mkdir(ws, { recursive: true }), mkdir(launchDir, { recursive: true })]);
    const env: Record<string, string> = { ...baseEnv, ...launch.env };
    let args = [...launch.args];
    if (isDsh) {
      const patch = join(home, DSH_PATCH_FILE);
      await writeFile(patch, dshPatchYaml("read_only"), "utf8");
      args = [...args, "--patch", patch];
      Object.assign(env, {
        DSH_HOME: home,
        DSH_AGENTS_HOME: home,
        DSH_PERMISSION_MODE: dshPermissionMode("read_only"),
        DSH_TELEMETRY_DISABLED: "1",
        // 检测不调模型：假密钥，连不上的地址。
        DEEPSEEK_API_KEY: "opendots-probe-no-key",
        DEEPSEEK_BASE_URL: "http://127.0.0.1:9",
      });
    }
    const cmd = resolveCommand(launch.command, args, nodePath);
    if (signal?.aborted) throw new ProbeAbortedError();
    const child = spawn(cmd.command, cmd.args, { env, cwd: launchDir });
    running = child;
    const io = probeIo(child);
    const session = new AcpSession({ agentId: `probe:${runtime.id}`, generation: 0, child: io, logger, toolMap: null, timers });
    try {
      let init: acp.InitializeResponse;
      try {
        init = await withTimeout(
          timers,
          timeoutMs,
          "ACP initialize ",
          Promise.race([session.initialize(), io.exited.then(() => Promise.reject(new Error("智能体进程退出了")))]),
          signal,
        );
      } catch (e) {
        if (e instanceof ProbeAbortedError) throw e;
        const se = io.spawnError();
        if (isNotFound(se)) return notFound(se!);
        if (e instanceof AcpProtocolVersionError) return { ...out, state: "error", message: `${name}：${e.message}，不能用` };
        const tail = io.stderrText();
        return { ...out, state: "error", message: `${name} 的 initialize 失败：${describeError(e)}${tail ? `\n${tail}` : ""}` };
      }
      out.capabilities = capabilitiesFromInitialize(init, runtime);
      const messages: string[] = [];
      if (!isDsh) {
        out.version = init.agentInfo?.version ?? null;
        out.versionMessage = UNTESTED_AGENT_MESSAGE;
      }
      if ((init.authMethods ?? []).length > 0 && !isDsh) {
        messages.push(`智能体声明了登录方式（${(init.authMethods ?? []).map((m) => m.name).join("、")}），OpenDots 不替它登录；需要的话先在终端里登录`);
      }
      if (isDsh) {
        try {
          const r = await withTimeout(
            timers,
            timeoutMs,
            "读模型列表",
            session.connection.agent.request(acp.methods.agent.session.new, { cwd: ws, mcpServers: [] }),
            signal,
          );
          const model = findCategory(r.configOptions, "model");
          const effort = findCategory(r.configOptions, "thought_level");
          out.models = model ? selectOptions(model).map((o) => o.name) : [];
          out.efforts = effort ? selectOptions(effort).map((o) => o.value) : [];
          if (init.agentCapabilities?.sessionCapabilities?.close) {
            await withTimeout(timers, 5_000, "session/close ", session.connection.agent.request(acp.methods.agent.session.close, { sessionId: r.sessionId })).catch(() => {});
          }
        } catch (e) {
          if (e instanceof ProbeAbortedError) throw e;
          return { ...out, state: "error", message: `读 DeepSeek Harness 的模型列表失败：${describeError(e)}` };
        }
        if (out.models.length === 0) messages.push("DeepSeek Harness 没有给出模型列表");
      }
      if (out.versionMessage) messages.unshift(out.versionMessage);
      return { ...out, state: "ready", message: messages.length ? messages.join("；") : null };
    } finally {
      // 中止时已经整组结束了，不再等宽限期
      if (signal?.aborted) child.kill("SIGKILL");
      else await stopProbe(child, io, timers).catch((e: unknown) => logger.warn("结束检测进程失败", { runtimeId: runtime.id, error: errorMessage(e) }));
      session.connection.close();
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await rm(dir, { recursive: true, force: true }).catch((e: unknown) => logger.warn("删除检测用的临时目录失败", { dir, error: errorMessage(e) }));
  }
}
