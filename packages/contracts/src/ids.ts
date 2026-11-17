// SPDX-License-Identifier: GPL-3.0-or-later
// 编号规则（m1-spec 2.1、5.2）：前缀 + UUIDv7；命令编号和由原生编号推导的编号用确定性的拼法。
import { z } from "zod";
import type { RuntimeKind } from "./enums.ts";

export const ID_PREFIX = {
  project: "prj",
  commandConfig: "cfg",
  workspace: "ws",
  dot: "dot",
  dotSession: "dss",
  dotMessage: "dmsg",
  dotTurn: "dtn",
  delivery: "dlv",
  workOrder: "wo",
  planStep: "stp",
  agent: "ag",
  agentTurn: "agt",
  item: "itm",
  request: "req",
  notification: "ntf",
  checkRun: "chk",
  merge: "mrg",
  account: "acc",
  process: "prc",
  event: "evt",
  effect: "eff",
  outbox: "obx",
  dotMail: "dml",
  infoTask: "inf",
  // 里程碑 3（m3-spec 8.1）
  memory: "mem",
  memoryWrite: "mwr",
  dotCompaction: "dcp",
  // 里程碑 4（m4-spec 2.2）：内置的用确定性编号 rt:<…>，你加的用 rt_<uuidv7>。
  runtime: "rt",
} as const;
export type IdKind = keyof typeof ID_PREFIX;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** 一个前缀的编号：`<prefix>_<uuidv7>`，或者 `<prefix>:<确定性的部分>`（比如 `itm:codex:ag_x:42`）。 */
export function idSchema(kind: IdKind) {
  const p = ID_PREFIX[kind];
  return z.string().regex(new RegExp(`^(?:${p}_${UUID}|${p}:[^\\s]+)$`), `需要 ${p}_ 开头的编号`);
}

export const ProjectId = idSchema("project");
export const CommandConfigId = idSchema("commandConfig");
export const WorkspaceId = idSchema("workspace");
export const DotId = idSchema("dot");
export const DotSessionId = idSchema("dotSession");
export const DotTurnId = idSchema("dotTurn");
export const DeliveryId = idSchema("delivery");
export const WorkOrderId = idSchema("workOrder");
export const AgentId = idSchema("agent");
export const AgentTurnId = idSchema("agentTurn");
export const ItemId = idSchema("item");
export const RequestId = idSchema("request");
export const NotificationId = idSchema("notification");
export const CheckRunId = idSchema("checkRun");
export const MergeId = idSchema("merge");
export const AccountId = idSchema("account");
export const ProcessId = idSchema("process");
export const EffectId = idSchema("effect");
export const DotMailId = idSchema("dotMail");
export const InfoTaskId = idSchema("infoTask");
export const MemoryId = idSchema("memory");
export const MemoryWriteId = idSchema("memoryWrite");
export const DotCompactionId = idSchema("dotCompaction");
export const RuntimeId = idSchema("runtime");

// ---------- 外部智能体条目（m4-spec 2.2、2.3） ----------

/** 内置的三个条目。Codex 一直存在、不能删；Claude、DeepSeek Harness 默认停用。 */
export const CODEX_RUNTIME_ID = "rt:codex";
export const CLAUDE_RUNTIME_ID = "rt:claude";
export const DEEPSEEK_HARNESS_RUNTIME_ID = "rt:acp:deepseek-harness";
export const BUILTIN_RUNTIME_IDS: readonly string[] = [CODEX_RUNTIME_ID, CLAUDE_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID];
/** Codex 条目的账号：里程碑 1～3 唯一的账号，编号不变（m4-spec 2.1）。 */
export const CODEX_ACCOUNT_ID = "acc:codex:default";

/**
 * 条目的账号编号（m4-spec 2.2）：一个条目就是一个账号。
 * `rt:codex` → `acc:codex:default`（不变）；其他 `rt:<其余>` → `acc:<其余>`（`rt:claude` → `acc:claude`）；
 * 你加的 `rt_<uuidv7>` → `acc:rt_<uuidv7>`。
 */
export function accountIdFor(runtimeId: string): string {
  if (runtimeId === CODEX_RUNTIME_ID) return CODEX_ACCOUNT_ID;
  if (runtimeId.startsWith("rt:")) return `acc:${runtimeId.slice("rt:".length)}`;
  return `acc:${runtimeId}`;
}

/** 命令编号：调用方给的任意非空字符串（网页每次操作生成），或者平台的确定性拼法 `cmd:…`。 */
export const CommandId = z.string().min(1).max(512);

/**
 * Dot 工具调用的命令编号里的会话编号（`cmd:dot:<dotSessionId>:…`，m2-spec 3.2）；不是这个格式返回 null。
 * actor=dot 的命令必须是这个格式，决策函数靠它认准调用方（core/src/handlers/helpers.ts 的 callerDot）。
 */
export function dotToolCommandSessionId(commandId: string): string | null {
  const m = /^cmd:dot:([^:]+):/.exec(commandId);
  return m ? m[1]! : null;
}

/** 确定性的编号拼法（5.2）。 */
export const ids = {
  dotToolCommand: (dotSessionId: string, messageOrdinal: number, callIndex: number) =>
    `cmd:dot:${dotSessionId}:${messageOrdinal}:${callIndex}`,
  dotRotate: (oldSessionId: string) => `cmd:dotrot:${oldSessionId}`,
  dotMessageAppend: (dotSessionId: string, ordinal: number) => `cmd:dotmsg:${dotSessionId}:${ordinal}`,
  dotMessageExclude: (dotSessionId: string, ordinal: number) => `cmd:dotexcl:${dotSessionId}:${ordinal}`,
  dotTurnStart: (dotTurnId: string) => `cmd:dotturn:${dotTurnId}:start`,
  dotTurnEnd: (dotTurnId: string) => `cmd:dotturn:${dotTurnId}:end`,
  dotPause: (dotTurnId: string) => `cmd:dotpause:${dotTurnId}`,
  effectResult: (effectId: string) => `cmd:eff:${effectId}`,
  ingest: (agentId: string, generation: number, seq: number) => `cmd:ing:${agentId}:${generation}:${seq}`,
  mcp: (agentId: string, generation: number, mcpRequestId: string | number) => `cmd:mcp:${agentId}:${generation}:${mcpRequestId}`,
  watchdog: (rule: string, objectId: string, version: number | string, repeat?: number) =>
    `cmd:wd:${rule}:${objectId}:${version}` + (repeat === undefined ? "" : `:${repeat}`),
  /** 信息搜集运行器每次模型请求之后的用量（m2-spec 4.1、7.1）。 */
  infoUsage: (infoTaskId: string, modelRequests: number) => `cmd:info:${infoTaskId}:${modelRequests}`,
  // ---- 里程碑 3（m3-spec 8.1） ----
  /** 一轮结束时的记忆使用次数（m3-spec 4.6）：重放不会重复计数。 */
  memoryUsage: (dotTurnId: string) => `cmd:memuse:${dotTurnId}`,
  /** runtime 发起的压缩（m3-spec 7.1）：ordinal 是发起时旧会话最后一条消息的序号（在库里，重启后不变）。 */
  dotCompactRequest: (sessionId: string, ordinal: number) => `cmd:dotcmp:req:${sessionId}:${ordinal}`,
  /** 压缩的阶段推进（m3-spec 7.2）。 */
  dotCompactionPhase: (dotCompactionId: string, phase: "saving_memory" | "summarizing" | "swapping") => `cmd:dotcmp:${dotCompactionId}:${phase}`,
  /** 压缩换会话（m3-spec 7.6）。 */
  dotCompactionSwap: (dotCompactionId: string) => `cmd:dotcmp:${dotCompactionId}:swap`,
  /** 压缩失败（m3-spec 7.8）。 */
  dotCompactionFail: (dotCompactionId: string) => `cmd:dotcmp:${dotCompactionId}:fail`,
  limitResume: (agentId: string, limitedSinceSeq: number) => `cmd:limit:${agentId}:${limitedSinceSeq}`,
  accountLimitExpired: (accountId: string, limitedUntil: string) => `cmd:acclimit:${accountId}:${limitedUntil}`,
  processExited: (processId: string) => `cmd:proc:${processId}:exited`,
  processStarted: (processId: string) => `cmd:proc:${processId}:started`,
  reconcile: (startedAt: string) => `cmd:reconcile:startup:${startedAt}`,
  codexItem: (agentId: string, nativeItemId: string) => `itm:codex:${agentId}:${nativeItemId}`,
  codexRequest: (agentId: string, generation: number, nativeRequestId: string | number) =>
    `req:codex:${agentId}:${generation}:${nativeRequestId}`,
  // ---- 里程碑 4（m4-spec 2.5）：按种类拼。Codex 的和上面两个一样；ACP 的条目编号由适配器把会话编号的前 8 位拼进 nativeItemId。 ----
  driverItem: (kind: RuntimeKind, agentId: string, nativeItemId: string) => `itm:${kind}:${agentId}:${nativeItemId}`,
  driverRequest: (kind: RuntimeKind, agentId: string, generation: number, nativeRequestId: string | number) =>
    `req:${kind}:${agentId}:${generation}:${nativeRequestId}`,
} as const;
