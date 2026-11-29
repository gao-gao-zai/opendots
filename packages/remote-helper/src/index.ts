// SPDX-License-Identifier: GPL-3.0-or-later
// @opendots/remote-helper：服务器上的临时助手（m7-spec 3.5、3.6）。协议部分另有子路径 ./protocol。
export * from "./protocol/index.ts";
export { Helper, type HelperOptions, type HandlerDeps, type PrepareResult, type ShutdownReason } from "./helper.ts";
export { hashMachineId, MACHINE_ID_FILES, normalizeMachineId, parseBootId, readHelperFacts, readMachineIdHash, type HelperFacts } from "./facts.ts";
export { createHelperRuntime, type RuntimeOptions } from "./runtime.ts";
export { ProcessService, PROC_ERROR, type ProcessServiceOptions } from "./proc/service.ts";
export { instanceLayout, rootFromHelperPath, helperInstanceKey, type InstanceLayout } from "./proc/layout.ts";
export { MARKER_ENV } from "./proc/kill.ts";
export { runRecordSchema, type RunRecord } from "./proc/records.ts";
export { GitRunner, SERVER_LOCK_HOST, type GitRunnerOptions, type OutSink } from "./platform/git.ts";
export { FsOps, RESERVED_TOP } from "./platform/fs.ts";
export { WsOps, capReplyText, toWsResult, type WsOpsOptions } from "./platform/ws.ts";
export { IngressForwarder, INGRESS_HOST, ingressPortOk, type IngressForwarderOptions } from "./forward/ingress.ts";
