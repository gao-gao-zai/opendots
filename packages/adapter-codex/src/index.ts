// SPDX-License-Identifier: GPL-3.0-or-later
// Codex App Server 适配器（m1-spec 4.4）。
export { CODEX_CAPABILITIES, CLIENT_INFO, CodexOpenError, appServerEnv, createCodexDriver, type CodexDriverDeps, type DriverDep } from "./driver.ts";
export { CodexSession, RequestNotLiveError, type CodexSessionOptions } from "./session.ts";
export { InvalidResponseError, classifyServerRequest, type RequestContext, type RequestDisposition } from "./requests.ts";
export {
  ENV_EXCLUDE,
  OPENDOTS_PERMISSION_PROFILE_PREFIX,
  newPermissionProfileName,
  denyReadConflicts,
  denyReadConflictProblem,
  type DenyReadConflict,
  CODEX_HOST_NATIVE_VERSION,
  CODEX_HOST_PERMISSION_POLICY,
  CODEX_HOST_PERMISSION_VERIFICATIONS,
  appServerArgs,
  approvalPolicyFor,
  buildThreadConfig,
  buildThreadResumeParams,
  buildThreadStartParams,
  checkSandbox,
  expectedSandbox,
  hostConfigProblem,
  isOfflineHost,
  supportsHostWorkspaceWrite,
  type ReportedSandbox,
  type SandboxCheck,
  type SandboxExpectation,
  type ThreadConfigInput,
} from "./config.ts";
export { JsonRpcConnection, RpcClosedError, RpcError, type RpcTransport, type InboundRequest, type InboundNotification } from "./jsonrpc.ts";
export { LoginGeneration } from "./login-generation.ts";
export { probeCodex, readCodexQuota, compareVersions, parseVersion, versionMessage, type ProbeOptions, type ProbeSpawn, type ProbeChild } from "./probe.ts";
export { TESTED_CODEX_VERSION } from "./protocol.ts";
export {
  WindowsSandboxSetupError,
  readWindowsSandboxReadiness,
  setupWindowsSandbox,
  type WindowsSandboxReadinessOptions,
  type WindowsSandboxSetupOptions,
  type WindowsSandboxSetupResult,
} from "./windows-setup.ts";
export {
  countDiffLines,
  countLines,
  epochSecondsToIso,
  failureKindOf,
  steerErrorKind,
  translateItem,
  translateRateLimits,
  translateTokenUsage,
  turnOutcome,
} from "./translate.ts";
export { silentAdapterLogger, type AdapterLogger } from "./logger.ts";
// 里程碑 5 A 块：Codex 当 Dot 的大脑（m5-spec 第 3 节）。
export {
  CODEX_DOT_CAPABILITIES,
  CodexDotOpenError,
  CodexDotSession,
  UNSEEN_TOOL,
  UnseenToolDetector,
  createCodexDotDriver,
  isMissingThreadError,
  toolResultData,
  userMessageText,
  type CodexDotBrainErrorKind,
  type CodexDotDriver,
  type CodexDotDriverDeps,
  type CodexDotSessionOptions,
  type DotTimers,
  type DotToolCheckRequest,
  type UnseenToolSignal,
} from "./dot-driver.ts";
export {
  DOT_FEATURES_FORCED,
  DOT_FEATURES_OFF,
  DOT_PERMISSION_PROFILE,
  DOT_SANDBOX_EXPECTATION,
  KNOWN_TOOLLESS_FEATURES,
  RESERVED_MCP_SERVER_NAMES,
  buildDotThreadConfig,
  buildDotThreadResumeParams,
  buildDotThreadStartParams,
  buildSummaryThreadParams,
  canonicalJson,
  dotAppServerArgs,
  dotConfigFingerprint,
  dotConfigProblem,
  fingerprintInput,
  knownToollessFeatures,
  readDotConfigFacts,
  unlistedEnabledFeatures,
  type DotConfigFacts,
  type DotThreadInput,
} from "./dot-config.ts";
export {
  DOT_CATALOG_DROPPED_KEYS,
  createDotCatalogs,
  dotCatalogDir,
  dotCatalogPath,
  dotModelCatalog,
  parseBundledModels,
  writeDotCatalog,
  type DotCatalogs,
  type DotCatalogsOptions,
  type ModelCatalog,
} from "./dot-catalog.ts";
export { ACCOUNT_READ_TIMEOUT_MS, detectCodexCostSource, isBuiltinOpenAiProvider, type CodexCostSource, type CostSourceTimers } from "./cost-source.ts";
export {
  CODEX_USER_INSTRUCTION_FILES,
  findCodexUserInstructions,
  type CodexUserInstructionFile,
  type CodexUserInstructions,
} from "./user-instructions.ts";
// 回放（9.4）：testkit 的场景测试也用。
export {
  matchFrame,
  parseTranscript,
  serializeTranscript,
  substitute,
  transcriptFromSpikeLog,
  TranscriptError,
  type TranscriptEntry,
} from "./replay/transcript.ts";
export { ReplayChild, ReplayPlayer, createReplay, type Chunking, type ReplayOptions } from "./replay/player.ts";
