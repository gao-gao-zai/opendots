// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 运行时（m1-spec 第 3 节）：专业 Dot 的"大脑"，基于 pi-agent-core。
export { DotRuntimeManager, dotEffectHandlers } from "./manager.ts";
export { DotRuntime, BLOCKED_STATUSES, RESTART_TOOL_TEXT, ABORTED_TOOL_TEXT, PURGE_TOOL_TEXT, PURGE_ABORT_TEXT, DEFAULT_RETRY_DELAYS_MS } from "./runtime.ts";
export type { DotRuntimeDeps, DotLogger, Timers } from "./deps.ts";
export { realTimers, consoleLogger } from "./deps.ts";
export { buildSystemPrompt, DEFAULT_ORCHESTRATION_GUIDE, DEFAULT_CHIEF_GUIDE, ROLE_LINE_RE, roleLine, type PromptInput } from "./prompt.ts";
export { buildBatchMessage, batchRole, selectBatch, localTimeWithOffset, localDate } from "./batch.ts";
export { toolCommand, formatCommandResult, buildAgentTools, NO_CHANGE_TEXT, MUTATING_TOOLS, MEMO_TOOLS } from "./tools.ts";
export { PAGE_CHARS } from "./read-tools.ts";
export { isDocPath, sourceFilesRead } from "./glob.ts";
export { estimateContextTokens, estimateTextTokens } from "./stream.ts";
