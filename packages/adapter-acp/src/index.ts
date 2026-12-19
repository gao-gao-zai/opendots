// SPDX-License-Identifier: GPL-3.0-or-later
// 通用 ACP 适配器（m4-spec 第 4 节）：用 @agentclientprotocol/sdk 2.7.0 的稳定版 v1，只从包根导入。
import * as acp from "@agentclientprotocol/sdk";
import type { RuntimeKind } from "@opendots/contracts";

export const ACP_DRIVER_KIND: RuntimeKind = "acp";
/** 客户端说的协议版本（m4-spec 4.1）。 */
export const ACP_PROTOCOL_VERSION: number = acp.PROTOCOL_VERSION;
/** 锁定的 SDK 版本（Apache-2.0）。 */
export const ACP_SDK_VERSION = "2.7.0";

export { createAcpDriver, type AcpDriverDeps } from "./driver.ts";
export {
  probeAcpRuntime,
  ProbeAbortedError,
  defaultProbeEnv,
  defaultProbeSpawn,
  probeIo,
  compareVersions,
  parseVersion,
  dshVersionMessage,
  UNTESTED_AGENT_MESSAGE,
  type AcpProbeDeps,
  type ProbeChild,
  type ProbeSpawn,
  type RuntimeProbeOutcome,
} from "./probe.ts";
export { acpSupportedLevels, capabilitiesFromInitialize, dshCapabilities, unknownAcpCapabilities, ACP_SUPPORTED_PROTOCOL_VERSION } from "./capabilities.ts";
export {
  DSH_BIN_RELATIVE,
  DSH_NPM_PACKAGE,
  DSH_PATCH_FILE,
  DSH_SUPPORTED_LEVELS,
  DSH_TESTED_VERSION,
  DSH_TOOL_MAP,
  dshApprovalPolicy,
  dshPatchYaml,
  dshPermissionMode,
  isDshRuntime,
} from "./dsh.ts";
export { AcpLevelError, planLaunch, resolveCommand, type LaunchPlan } from "./launch.ts";
export { AcpOpenError, AcpProtocolVersionError, InvalidResponseError, RequestNotLiveError, describeError } from "./errors.ts";
export { AcpSession, CLIENT_CAPABILITIES, CLIENT_INFO } from "./session.ts";
export { checkReportServer, type ReportCheck } from "./report-check.ts";
export {
  blockText,
  classifyError,
  clip,
  currentName,
  emptyTool,
  findCategory,
  isToolDone,
  matchEffort,
  matchModel,
  mergeTool,
  rpcErrorText,
  selectOptions,
  stopReasonOutcome,
  toolOutput,
  toolShape,
  toolStatus,
  toolText,
  type ToolShape,
  type ToolState,
} from "./translate.ts";
export { AcpWire, type AcpIo, type RpcErrorBody, type WireFrame, type WireHooks } from "./wire.ts";
export { errorMessage, silentAdapterLogger, type AdapterLogger } from "./logger.ts";
