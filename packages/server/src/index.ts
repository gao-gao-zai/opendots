// SPDX-License-Identifier: GPL-3.0-or-later
// @opendots/server 的公开入口：组装好的服务，以及场景测试要用的几个类型。
export { createOpenDots, VERSION, type OpenDots, type OpenDotsOptions, type RestartRequest, type RestartRequestInput } from "./app.ts";
export { GateController, STARTUP_HOLDS, type GatePhase, type StartupHold } from "./runtime/gate.ts";
export { runServiceLoop, type LoopOutcome, type LoopRound, type LoopService, type ServiceLoopDeps } from "./runtime/service-loop.ts";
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
// 密钥库（m5-spec 第 9 节）：场景测试要用的错误类型、状态，和测试用的 Argon2 小参数（真服务用默认参数和 9.2 的范围）
export { VaultManager, type VaultInfo, type VaultStatus } from "./secrets/manager.ts";
export { RetryLaterError, VaultBusyError, VaultLockedError, VaultStateError, WrongPassphraseError } from "./secrets/errors.ts";
export { VaultKeyMismatchError, VaultRecoveryError } from "./secrets/recovery.ts";
export { keyIdOf, nextFileOf, nodeArgon2id, readKeyFile, type Argon2Fn } from "./secrets/key-file.ts";
export { TEST_KDF, TEST_KDF_LIMITS } from "./secrets/testing.ts";
export { ROLE_LINE_RE, roleLine } from "./dot/prompt.ts";
// 信息搜集（m2-spec 第 4 节）：场景测试给 OpenDotsOptions.info 换假的搜索来源、主机名解析、工具提供者时要用的类型
export type { SearchOutcome, SearchRequest, SearchSource } from "./info/search/index.ts";
export type { LookupFn } from "./info/ssrf.ts";
export type { InfoToolContext, InfoToolProvider, InfoToolSet } from "./info/index.ts";
// 远程 MCP（4.3 第 4 条）：设置页"列出工具"用的同一个函数（算勾选时存的哈希）、web 任务的工具提供者，场景测试照生产的样子用。
export {
  createMcpToolProvider,
  listMcpServerTools,
  mcpToolHash,
  type McpListedTool,
  type McpProbeOptions,
  type McpToolProviderOptions,
  type McpToolsChange,
} from "./info/mcp/index.ts";
// 只给测试用的自签证书在单独的子路径 "@opendots/server/testing"（info/testing/index.ts），不从这里导出。
