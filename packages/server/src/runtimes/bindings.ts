// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4：B 块（ACP）、C 块（Claude）在 server 这边要用的函数（m4-spec 第 14 节，接口见 interfaces.md）。
// 后台接线（D 块）只通过这一份 RuntimeBindings 调它们：测试换成假的，app.ts 用 defaultRuntimeBindings。
// ACP：@opendots/adapter-acp、./acp-install.ts、./acp-registry.ts；Claude：@opendots/adapter-claude、./claude-install.ts。
import { createAcpDriver, probeAcpRuntime, type AcpDriverDeps, type AcpProbeDeps } from "@opendots/adapter-acp";
import { createAntigravityDriver, probeAntigravityRuntime, type AntigravityDriverDeps, type AntigravityProbeDeps } from "@opendots/adapter-antigravity";
import { createClaudeDriver, probeClaudeRuntime, type ClaudeDriverDeps, type ClaudeProbeDeps } from "@opendots/adapter-claude";
import type { AgentDriver, AgentRuntime, RuntimeStatus } from "@opendots/contracts";
import { createBuiltinDriver, probeBuiltinRuntime, type BuiltinDriverDeps, type BuiltinProbeDeps } from "../builtin/driver.ts";
import { installAcpRuntime, type AcpInstallDeps, type AcpInstallResult, type SpawnInstall } from "./acp-install.ts";
import { fetchAcpRegistry, type FetchLike } from "./acp-registry.ts";
import { findClaudeSdk, installClaudeSdk, type ClaudeInstallDeps, type ClaudeInstallResult, type ClaudeNpmCommand } from "./claude-install.ts";
import { layout } from "../runtime/layout.ts";

export type { AcpDriverDeps, AcpInstallDeps, AcpInstallResult, AcpProbeDeps, AntigravityDriverDeps, AntigravityProbeDeps, BuiltinDriverDeps, BuiltinProbeDeps, ClaudeDriverDeps, ClaudeInstallDeps, ClaudeInstallResult, ClaudeProbeDeps, FetchLike, SpawnInstall };

/** 跑 npm 的命令（node 加 npm-cli.js，或者 PATH 里的 npm）：ACP、Claude 的安装共用。 */
export type NpmCommand = ClaudeNpmCommand;

/** 检测结果（interfaces.md）：条目的 status 去掉 probedAt，时间由后台填。 */
export type RuntimeProbeOutcome = Omit<RuntimeStatus, "probedAt">;

export interface RuntimeBindings {
  createAcpDriver(deps: AcpDriverDeps): AgentDriver;
  /** 检测（m4-spec 7.1）：deps.signal 中止时立刻结束检测进程。 */
  probeAcpRuntime(deps: AcpProbeDeps): Promise<RuntimeProbeOutcome>;
  createAntigravityDriver(deps: AntigravityDriverDeps): AgentDriver;
  probeAntigravityRuntime(deps: AntigravityProbeDeps): Promise<RuntimeProbeOutcome>;
  createClaudeDriver(deps: ClaudeDriverDeps): AgentDriver;
  probeClaudeRuntime(deps: ClaudeProbeDeps): Promise<RuntimeProbeOutcome>;
  createBuiltinDriver?(deps: BuiltinDriverDeps): AgentDriver;
  probeBuiltinRuntime?(deps: BuiltinProbeDeps): Promise<RuntimeProbeOutcome>;
  /** 结果里的 needsChecksumConfirm：注册表的二进制包没有 sha256，要你确认一次（m4-spec 4.7、D-271）。 */
  installAcpRuntime(runtime: AgentRuntime, deps: AcpInstallDeps): Promise<AcpInstallResult>;
  installClaudeSdk(runtime: AgentRuntime, deps: ClaudeInstallDeps): Promise<ClaudeInstallResult>;
  /** 官方 ACP 注册表的条目（m4-spec 4.7），原样回给网页。 */
  fetchAcpRegistry(fetch: FetchLike): Promise<unknown[]>;
  /** claude-runner 的入口文件：按 layout（m6-spec 4.1），开发时是 packages/claude-runner/src/main.ts，打包后是 app/claude-runner.mjs。 */
  claudeRunnerEntry(): string;
  /**
   * 数据目录里已经装好的 SDK 的入口文件，没装为 null（m4-spec 5.2）。只认 `<数据目录>/claude-sdk/<版本号>/`：
   * 装到一半的暂存目录（.staging-…）、换下来的旧目录（.old-…）不算。
   */
  findClaudeSdk(dataDir: string): string | null;
}

export const defaultRuntimeBindings: RuntimeBindings = {
  createAcpDriver,
  probeAcpRuntime,
  createAntigravityDriver,
  probeAntigravityRuntime: async (deps) => (await probeAntigravityRuntime(deps)).outcome,
  createClaudeDriver,
  probeClaudeRuntime,
  createBuiltinDriver,
  probeBuiltinRuntime,
  installAcpRuntime,
  installClaudeSdk,
  fetchAcpRegistry: (fetch) => fetchAcpRegistry(fetch),
  claudeRunnerEntry: () => layout().claudeRunnerEntry,
  findClaudeSdk,
};
