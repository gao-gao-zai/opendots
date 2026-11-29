// SPDX-License-Identifier: GPL-3.0-or-later
// @opendots/remote-helper：服务器上的临时助手（m7-spec 3.5、3.6）。协议部分另有子路径 ./protocol。
export * from "./protocol/index.ts";
export { Helper, type HelperOptions, type HandlerDeps, type PrepareResult, type ShutdownReason } from "./helper.ts";
export { hashMachineId, MACHINE_ID_FILES, normalizeMachineId, parseBootId, readHelperFacts, readMachineIdHash, type HelperFacts } from "./facts.ts";
