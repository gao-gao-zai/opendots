// SPDX-License-Identifier: GPL-3.0-or-later
// 起 runner 要的东西（m4-spec 5.3）：依赖、命令行、runner 自己的环境变量、配置目录。
import path from "node:path";
import type { AgentRuntime, ClaudeAuth, ProcessManager } from "@opendots/contracts";
import type { AdapterLogger } from "./versions.ts";

interface ProbeReadable {
  on(event: "data", cb: (chunk: Buffer | string) => void): unknown;
}

/** 检测用的子进程接口（node:child_process 的子集，测试里可以换成假的）。 */
export interface ProbeChild {
  stdout: ProbeReadable;
  stderr: ProbeReadable;
  stdin: { write(data: string): unknown; end(): unknown };
  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type ProbeSpawn = (command: string, args: string[], opts: { env: Record<string, string>; cwd?: string }) => ProbeChild;

/** 计时器（测试注入用）。和 server 的 AdapterTimers 一样宽：句柄不管是什么类型。 */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ClaudeDriverDeps {
  processes: ProcessManager;
  runtime: AgentRuntime;
  /** 跑 runner 的 node。 */
  nodePath: string;
  /** runner 的入口文件：后台服务按 layout 给（开发时是 claude-runner 的 src/main.ts，打包后是 app/claude-runner.mjs）。 */
  runnerEntry: string;
  /** 数据目录里装的 SDK 的入口文件；还没装为 null（m4-spec 5.2）。 */
  sdkEntry: string | null;
  logger?: AdapterLogger;
  timers?: Timers;
  // ---- 以下可选，测试和 server 用 ----
  /** initialize + session.open 的总超时，默认 120 秒。 */
  openTimeoutMs?: number;
  /** 检测不经过进程管理器（它会给每个进程提交 process.started），直接起一个短命的 runner。 */
  probeSpawn?: ProbeSpawn;
  /** 检测用的 runner 和 Claude 的基础环境变量；默认从平台的环境里取白名单。 */
  probeEnv?: Record<string, string>;
  /** 检测的总超时，默认 90 秒（CLI 冷启动要几秒）。 */
  probeTimeoutMs?: number;
  /** 推入消息的 uuid，测试用。 */
  uuid?: () => string;
  /** CLAUDE_AGENT_SDK_CLIENT_APP 的版本部分，默认 0.1.0。 */
  clientVersion?: string;
}

export function claudeAuth(runtime: AgentRuntime): ClaudeAuth {
  return runtime.claude?.auth ?? "api_key";
}

/** `node <runner 入口> --sdk <SDK 入口文件>`（m4-spec 5.3）。 */
export function runnerArgs(runnerEntry: string, sdkEntry: string): string[] {
  return [runnerEntry, "--sdk", sdkEntry];
}

/**
 * runner 进程自己的环境变量：核心给的白名单，去掉 `ANTHROPIC_*` 和 `*_API_KEY`。Claude 进程的环境由 runner
 * 按 session.open 的 env 另拼（SDK 的 env 选项是整个替换），runner 自己用不着密钥，也就不让它出现在
 * runner 的 /proc/<pid>/environ 里。
 */
export function runnerProcessEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("ANTHROPIC_") || k.endsWith("_API_KEY") || k === "CLAUDE_CONFIG_DIR") continue;
    out[k] = v;
  }
  return out;
}

/** 检测时的基础环境变量：从平台的环境里取白名单（m4-spec 9.3），不带任何密钥和代理设置。 */
export function defaultProbeEnv(src: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    const v = src[k];
    if (typeof v === "string" && v !== "") out[k] = v;
  }
  out.NO_PROXY = "127.0.0.1,localhost,::1";
  out.no_proxy = out.NO_PROXY;
  return out;
}

/** 打开会话失败的原因：配置不对。 */
export class ClaudeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeConfigError";
  }
}

/**
 * CLAUDE_CONFIG_DIR（m4-spec 5.3）：API 密钥时按 Agent 分开，`<stateDir>/claude`；订阅登录时是条目的配置目录。
 */
export function claudeConfigDir(runtime: AgentRuntime, stateDir: string | null | undefined): string {
  if (claudeAuth(runtime) === "subscription") {
    const d = runtime.claude?.configDir;
    if (!d) throw new ClaudeConfigError(`订阅登录的条目 ${runtime.name} 没有配置目录`);
    return d;
  }
  if (!stateDir) throw new ClaudeConfigError("没有这个 Agent 的状态目录，放不了 Claude 的配置目录");
  return path.join(stateDir, "claude");
}
