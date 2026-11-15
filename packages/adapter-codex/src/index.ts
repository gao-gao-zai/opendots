// SPDX-License-Identifier: GPL-3.0-or-later
// Codex App Server 适配器（m1-spec 4.4）。
export { CODEX_CAPABILITIES, CLIENT_INFO, CodexOpenError, appServerEnv, createCodexDriver, type CodexDriverDeps, type DriverDep } from "./driver.ts";
export { CodexSession, RequestNotLiveError, type CodexSessionOptions } from "./session.ts";
export { InvalidResponseError, classifyServerRequest, type RequestContext, type RequestDisposition } from "./requests.ts";
export {
  ENV_EXCLUDE,
  OPENDOTS_PERMISSION_PROFILE,
  appServerArgs,
  approvalPolicyFor,
  buildThreadConfig,
  buildThreadResumeParams,
  buildThreadStartParams,
  checkSandbox,
  expectedSandbox,
  type ReportedSandbox,
  type SandboxCheck,
  type SandboxExpectation,
  type ThreadConfigInput,
} from "./config.ts";
export { JsonRpcConnection, RpcClosedError, RpcError, type RpcTransport, type InboundRequest, type InboundNotification } from "./jsonrpc.ts";
export { probeCodex, compareVersions, parseVersion, versionMessage, type ProbeOptions, type ProbeSpawn, type ProbeChild } from "./probe.ts";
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
