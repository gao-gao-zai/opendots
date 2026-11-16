// SPDX-License-Identifier: GPL-3.0-or-later
// HTTP 层（m1-spec 7）对外的接口。
export { API_CSP, PAGE_CSP, createHttpApp } from "./app.ts";
export { startHttpServer, type RunningHttpServer } from "./server.ts";
export {
  PairingManager,
  PAIRING_TTL_MS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  sessionHashOf,
  type PairingManagerOptions,
} from "./auth.ts";
export type { HttpAppDeps, HttpLogger, InfoProbeCall, InfoProbes, InfoProbeUsage, PurgeLeakInput } from "./deps.ts";
export { HttpError, STATUS_BY_CODE } from "./errors.ts";
// 信息搜集任务的文件格式（info/<编号>/log.jsonl、pages/<n>.md），D 块的运行器写文件时照这个格式
export { INFO_LOG_FILE, INFO_PAGES_DIR, formatInfoPageFile, parseInfoLog, parseInfoPageFile } from "./info-files.ts";
export { buildOpenApiDocument } from "./openapi.ts";
export { HEARTBEAT_MS, RESYNC_THRESHOLD, formatSse, openEventStream, realScheduler, type Scheduler, type StreamFilter } from "./sse.ts";
