// SPDX-License-Identifier: GPL-3.0-or-later
export {
  ApprovalBinder,
  ApprovalError,
  approvalFingerprint,
  type ApprovalBinderOptions,
  type ApprovalBindingInput,
  type ApprovalDecision,
  type ApprovalErrorCode,
  type IssuedApproval,
} from "./approvals.ts";
export {
  MAX_RESPONSE_BYTES,
  ToolHostClient,
  ToolHostRpcError,
  type ToolHostClientOptions,
  type ToolHostClientState,
  type ToolHostTransport,
} from "./client.ts";
export {
  buildPlatformStatusSummary,
  createBuiltinDriver,
  probeBuiltinRuntime,
  type BuiltinDriverDeps,
  type BuiltinProbeDeps,
} from "./driver.ts";
export {
  BUILTIN_ENV_NAMES,
  buildBuiltinEnv,
  collectProtectedPaths,
  ensureBuiltinAgentDirs,
  resolveToolHostEntry,
  type BuildBuiltinEnvInput,
  type BuiltinAgentDirs,
  type CollectProtectedPathsInput,
  type ProtectedPathsResult,
} from "./env.ts";
export {
  BuiltinHostLaunchError,
  ManagedToolHost,
  launchManagedToolHost,
  type CallManagedToolOptions,
  type LaunchManagedToolHostInput,
  type ManagedToolHostDeps,
} from "./host-manager.ts";
export {
  buildBuiltinSystemPrompt,
  contextWarningPrompt,
  type BuiltinSystemPromptInput,
} from "./prompt.ts";
export {
  findBwrapPath,
  prepareBuiltinLaunch,
  probeBuiltinSandbox,
  requiresDispatchApproval,
  type PrepareBuiltinLaunchInput,
  type PrepareBuiltinLaunchResult,
} from "./sandbox.ts";
export {
  BuiltinSession,
  CONTEXT_WARN_FRACTION,
  generateBuiltinThreadId,
  loadBuiltinTranscript,
  type BuiltinSessionDeps,
  type BuiltinTimers,
} from "./session.ts";
export {
  createBuiltinTools,
  submitBuiltinReport,
  type BuiltinToolsContext,
  type ToolApprovalResult,
} from "./tools.ts";
