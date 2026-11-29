// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 适配器（m4-spec 5.1）：跑在核心进程里，起 claude-runner、说 runner 的协议（claude-runner/src/protocol.ts，MIT），
// 用 zod 校验 runner 发来的每条消息。
import type { RuntimeKind } from "@opendots/contracts";

export const CLAUDE_DRIVER_KIND: RuntimeKind = "claude";

export {
  CLAUDE_CAPABILITIES,
  CLAUDE_MIN_CLI_VERSION,
  CLAUDE_RUNNER_PROTOCOL_VERSION,
  CLAUDE_SDK_PACKAGES,
  CLAUDE_SUPPORTED_LEVELS,
  CLAUDE_TESTED_CLI_VERSION,
  CLAUDE_TESTED_SDK_VERSION,
  claudeCapabilities,
  claudeRemoteSdkMissing,
  claudeRemoteVersionProblem,
  claudeVersionLabel,
  claudeVersionMessage,
  claudeVersionProblem,
  compareVersions,
  silentAdapterLogger,
  type AdapterLogger,
} from "./versions.ts";
export { ClaudeOpenError, createClaudeDriver, sessionOpenParams } from "./driver.ts";
export { ClaudeProbeAbortedError, defaultProbeSpawn, probeClaudeRuntime, type ClaudeProbeDeps, type RuntimeProbeOutcome } from "./probe.ts";
export {
  claudeAuth,
  claudeConfigDir,
  ClaudeConfigError,
  defaultProbeEnv,
  runnerArgs,
  runnerProcessEnv,
  type ClaudeDriverDeps,
  type ClaudeRemoteLaunch,
  type ProbeChild,
  type ProbeSpawn,
} from "./launch.ts";
export { ClaudeSession, InvalidResponseError, remoteClaudeCostSource, RequestNotLiveError } from "./session.ts";
export {
  CLAUDE_DOT_CAPABILITIES,
  CLAUDE_DOT_CHECK_TEXT,
  CLAUDE_DOT_LOCK_EXIT_CODES,
  CLAUDE_DOT_PRESERVE_INSTRUCTIONS,
  ClaudeDotOpenError,
  ClaudeDotSession,
  ClaudeDotSummaryError,
  claudeDotLockExitReason,
  claudeDotVersionProblem,
  createClaudeDotDriver,
  dotAllowedTools,
  dotRunnerEnv,
  dotSelfCheck,
  type ClaudeDotBrainErrorKind,
  type ClaudeDotDriverDeps,
  type ClaudeDotLaunch,
  type ClaudeDotLaunchInput,
  type ClaudeDotLockExitCode,
} from "./dot.ts";
export { RunnerClosedError, RunnerProtocolError, RunnerRpc, RunnerRpcError } from "./rpc.ts";
// runner 的入口文件不在这里给（m6-spec 4.1、4.2）：驱动、检测、Dot 大脑都从参数 runnerEntry 拿，后台服务按 layout 传
// （开发时是 claude-runner 的 src/main.ts，打包后是 app/claude-runner.mjs）。源码里的位置在 @opendots/claude-runner/entry，
// 只给测试和开发用；这里不再转出，免得它（按 import.meta.url 拼的路径）跟着打进服务。
export type * from "@opendots/claude-runner/protocol";
export {
  CLAUDE_BUILTIN_TOOLS_2_1_326,
  DOT_MCP_SERVER,
  DOT_TOOL_PREFIX,
  RESEED_FALLBACK_TEXT,
  classifyClaudeAccount,
  RUNNER_ERRORS,
  RUNNER_FEATURE_REMOTE,
  RUNNER_FEATURES,
  RUNNER_METHODS,
  RUNNER_PROTOCOL_VERSION,
} from "@opendots/claude-runner/protocol";
/** 给 testkit 的假 runner 用（m5-spec 12.1）：runner 真的参数校验、query 参数、init 核对、消息拼法。 */
export {
  buildDotQueryOptions,
  buildOneshotOptions,
  checkDotInit,
  composedUserMessage,
  plainUserMessage,
  steerUserMessage,
  validateDotOpen,
  validateOneshot,
  type InitCheckFailure,
  type SdkMessage,
  type SdkOptions,
  type SdkUserMessageIn,
} from "@opendots/claude-runner";
