// SPDX-License-Identifier: GPL-3.0-or-later
// @opendots/server 的公开入口：组装好的服务，以及场景测试要用的几个类型。
export { createOpenDots, VERSION, type OpenDots, type OpenDotsOptions } from "./app.ts";
export { resolvePaths, systemClock, consoleLogger, type Logger } from "./runtime/basics.ts";
export type { Clock, Paths } from "./types.ts";
export { codexBaseEnv } from "./runtime/env.ts";
export { defaultMasterKeyFile, legacyMasterKeyFile, MasterKeyConflictError, MasterKeyMissingError } from "./runtime/master-key.ts";
export type { Scheduler } from "./executor/index.ts";
export type { PlatformProcessManager, ProcessManagerDeps } from "./process/index.ts";
export { createProcessManager } from "./process/index.ts";
export { createFileLogger, type FileLogger, type FileLoggerOptions } from "./runtime/file-logger.ts";
export { InstanceLockedError, acquireInstanceLock, type InstanceLock } from "./runtime/instance-lock.ts";
export { StartupCheckError } from "./runtime/self-check.ts";
export { ROLE_LINE_RE, roleLine } from "./dot/prompt.ts";
// 信息搜集（m2-spec 第 4 节）：场景测试给 OpenDotsOptions.info 换假的搜索来源、主机名解析、工具提供者时要用的类型
export type { SearchOutcome, SearchRequest, SearchSource } from "./info/search/index.ts";
export type { LookupFn } from "./info/ssrf.ts";
export type { InfoToolContext, InfoToolProvider, InfoToolSet } from "./info/index.ts";
