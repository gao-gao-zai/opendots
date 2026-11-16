// SPDX-License-Identifier: GPL-3.0-or-later
// HTTP 层（m1-spec 7）对外的接口。
export { createHttpApp } from "./app.ts";
export { startHttpServer, type RunningHttpServer } from "./server.ts";
export {
  PairingManager,
  PAIRING_TTL_MS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  sessionHashOf,
  type PairingManagerOptions,
} from "./auth.ts";
export type { HttpAppDeps, HttpLogger, InfoProbes, PurgeLeakInput } from "./deps.ts";
export { HttpError, STATUS_BY_CODE } from "./errors.ts";
export { buildOpenApiDocument } from "./openapi.ts";
export { HEARTBEAT_MS, RESYNC_THRESHOLD, formatSse, openEventStream, realScheduler, type Scheduler, type StreamFilter } from "./sse.ts";
