// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4：B 块（ACP）、C 块（Claude）在 server 这边要用的函数（m4-spec 第 14 节，接口见 interfaces.md）。
// 后台接线（D 块）只通过这一份 RuntimeBindings 调它们：测试换成假的，app.ts 用 defaultRuntimeBindings。
// B、C 合并之前，defaultRuntimeBindings 是占位实现：建得出驱动，开会话、检测、安装都报"还没接上"。
// 合并时把占位换成真的导入（@opendots/adapter-acp、@opendots/adapter-claude、./acp-install.ts、./acp-registry.ts、
// ./claude-install.ts），并给 server 的 package.json 加上两个适配器包。
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { AdapterLogger } from "@opendots/adapter-codex";
import { codexCapabilities, type AgentDriver, type AgentRuntime, type ProcessManager, type RuntimeLaunch, type RuntimeStatus } from "@opendots/contracts";

/** 检测结果（interfaces.md）：条目的 status 去掉 probedAt，时间由后台填。 */
export type RuntimeProbeOutcome = Omit<RuntimeStatus, "probedAt">;

export interface AdapterTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AcpDriverDeps {
  processes: ProcessManager;
  runtime: AgentRuntime;
  logger?: AdapterLogger;
  timers?: AdapterTimers;
}

export interface ClaudeDriverDeps {
  processes: ProcessManager;
  runtime: AgentRuntime;
  /** 跑 runner 用的 node（平台自己的 process.execPath）。 */
  nodePath: string;
  /** claude-runner 的入口文件。 */
  runnerEntry: string;
  /** 装好的 SDK 的入口文件；还没装为 null。 */
  sdkEntry: string | null;
  logger?: AdapterLogger;
  timers?: AdapterTimers;
}

/** 跑 npm 的命令（node 加 npm-cli.js，或者 PATH 里的 npm）。 */
export interface NpmCommand {
  command: string;
  args: string[];
}

/** 跑一条安装命令（npm、下载后的解包）：在平台容器里跑，环境变量由后台拼好（带代理设置，不带密钥）。 */
export type SpawnInstall = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export interface AcpInstallDeps {
  dataDir: string;
  npm: NpmCommand;
  fetch: typeof globalThis.fetch;
  spawnInstall: SpawnInstall;
  log: (line: string) => void;
  /** 你在网页上确认了"注册表的包没有校验和也装"（runtime.install 的 confirmNoChecksum）。 */
  confirmNoChecksum?: boolean;
}

export interface ClaudeInstallDeps {
  dataDir: string;
  npm: NpmCommand;
  spawnInstall: SpawnInstall;
  log: (line: string) => void;
}

export interface RuntimeBindings {
  createAcpDriver(deps: AcpDriverDeps): AgentDriver;
  probeAcpRuntime(deps: AcpDriverDeps & { tmpRoot: string }): Promise<RuntimeProbeOutcome>;
  createClaudeDriver(deps: ClaudeDriverDeps): AgentDriver;
  probeClaudeRuntime(deps: ClaudeDriverDeps): Promise<RuntimeProbeOutcome>;
  installAcpRuntime(runtime: AgentRuntime, deps: AcpInstallDeps): Promise<{ ok: boolean; message: string; launch?: Partial<RuntimeLaunch> }>;
  installClaudeSdk(runtime: AgentRuntime, deps: ClaudeInstallDeps): Promise<{ ok: boolean; message: string; sdkEntry?: string }>;
  /** 官方 ACP 注册表的条目（m4-spec 4.7），原样回给网页。 */
  fetchAcpRegistry(fetch: typeof globalThis.fetch): Promise<unknown[]>;
  /** claude-runner 的入口文件。 */
  claudeRunnerEntry(): string;
  /** 数据目录里已经装好的 SDK 的入口文件，没装为 null（m4-spec 5.2）。 */
  findClaudeSdk(dataDir: string): string | null;
}

const NOT_WIRED = "还没接上（等 B、C 块合并）";

function placeholderDriver(kind: "claude" | "acp"): AgentDriver {
  return {
    kind,
    capabilities: codexCapabilities(),
    probe: () => Promise.reject(new Error(`${kind} 适配器${NOT_WIRED}`)),
    openSession: () => Promise.reject(new Error(`${kind} 适配器${NOT_WIRED}`)),
  };
}

/** SDK 装在 <数据目录>/claude-sdk/<版本>/ 下（m4-spec 5.2）：取版本号最大的一份里的入口文件。 */
export function findClaudeSdkIn(dataDir: string): string | null {
  const root = join(dataDir, "claude-sdk");
  let versions: string[];
  try {
    versions = readdirSync(root);
  } catch {
    return null;
  }
  const sorted = versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const v of sorted) {
    const entry = join(root, v, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
    if (existsSync(entry)) return entry;
  }
  return null;
}

export const defaultRuntimeBindings: RuntimeBindings = {
  createAcpDriver: () => placeholderDriver("acp"),
  probeAcpRuntime: () => Promise.reject(new Error(`ACP 检测${NOT_WIRED}`)),
  createClaudeDriver: () => placeholderDriver("claude"),
  probeClaudeRuntime: () => Promise.reject(new Error(`Claude 检测${NOT_WIRED}`)),
  installAcpRuntime: async () => ({ ok: false, message: `ACP 安装${NOT_WIRED}` }),
  installClaudeSdk: async () => ({ ok: false, message: `Claude SDK 安装${NOT_WIRED}` }),
  fetchAcpRegistry: () => Promise.reject(new Error(`ACP 注册表${NOT_WIRED}`)),
  claudeRunnerEntry: () => join(import.meta.dirname, "..", "..", "..", "claude-runner", "src", "index.ts"),
  findClaudeSdk: findClaudeSdkIn,
};
