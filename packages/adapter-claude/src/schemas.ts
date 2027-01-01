// SPDX-License-Identifier: GPL-3.0-or-later
// runner 发来的每条消息的 zod 校验（m4-spec 5.1）。协议的 TS 类型在 claude-runner/src/protocol.ts（MIT），
// 这里的 schema 和它逐项对应；对不上时编译不过（见文件末尾的类型核对）。
import { AgentEvent, ClaudeQuotaSample } from "@opendots/contracts";
import type {
  InitializeResult,
  OneshotRunResult,
  ProbeResult,
  RunnerAgentEvent,
  RunnerContextUsage,
  RunnerDotEvent,
  RunnerLog,
  RunnerMethod,
  RunnerMethodMap,
  RunnerOutputDelta,
  RunnerSteerResult,
  SessionOpenResult,
} from "@opendots/claude-runner/protocol";
import { z } from "zod";

const RpcId = z.union([z.number(), z.string()]);

export const RpcErrorObject = z.object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() });

/** runner 发来的一行：响应或通知。runner 不向核心发请求。 */
export const RunnerFrame = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id: RpcId, result: z.unknown() }).strict(),
  z.object({ jsonrpc: z.literal("2.0"), id: RpcId.nullable(), error: RpcErrorObject }).strict(),
  z.object({ jsonrpc: z.literal("2.0"), method: z.string(), params: z.unknown().optional() }).strict(),
]);
export type RunnerFrame = z.infer<typeof RunnerFrame>;

export const InitializeResultSchema = z.object({
  protocolVersion: z.number().int(),
  /** v2 起有（m5-spec 4.2）。 */
  features: z.array(z.string()).optional(),
  runnerVersion: z.string(),
  sdkVersion: z.string().nullable(),
  cliVersion: z.string().nullable(),
});

/** CLI 报的账号信息（服务器上的条目，m7-spec 8.2）。 */
export const RunnerAccountInfoSchema = z.object({
  apiKeySource: z.string().nullable(),
  tokenSource: z.string().nullable(),
  apiProvider: z.string().nullable(),
  subscriptionType: z.string().nullable(),
});

export const ProbeResultSchema = z.object({
  models: z.array(z.object({ id: z.string(), displayName: z.string().nullable(), efforts: z.array(z.string()) })),
  apiKeySource: z.string().nullable(),
  tokenSource: z.string().nullable(),
  authenticated: z.boolean(),
  message: z.string().nullable(),
  account: RunnerAccountInfoSchema.optional(),
});

export const SessionOpenResultSchema = z.object({ nativeThreadId: z.string().min(1), tools: z.array(z.string()).optional() });

export const SteerResultSchema = z.enum(["steered", "no_active_turn", "not_steerable"]);

export const OutputDeltaSchema = z.object({
  itemId: z.string(),
  kind: z.enum(["command_output", "assistant_text", "reasoning"]),
  chunk: z.string(),
});

export const RunnerLogSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error"]),
  message: z.string(),
  data: z.unknown().optional(),
});

// ---------- v2：Dot 模式（m5-spec 4.2） ----------

const Num = z.number().finite();
const NonNeg = z.number().finite().nonnegative();

export const ContextUsageSchema = z.object({
  maxTokens: NonNeg,
  rawMaxTokens: NonNeg,
  autoCompactThreshold: NonNeg.nullable(),
  isAutoCompactEnabled: z.boolean(),
  totalTokens: NonNeg.nullable(),
});

export const OneshotRunResultSchema = z.object({
  text: z.string(),
  usage: z.object({ inputTokens: NonNeg, outputTokens: NonNeg, cacheReadTokens: NonNeg, cacheWriteTokens: NonNeg }),
  costUsd: Num.nullable(),
});

export const AnswerUsageSchema = z.object({
  inputTokens: NonNeg.nullable().optional(),
  outputTokens: NonNeg.nullable().optional(),
  cacheReadTokens: NonNeg.nullable().optional(),
  cacheWriteTokens: NonNeg.nullable().optional(),
  costUsd: NonNeg.nullable().optional(),
});

const TurnFailureKindSchema = z.enum(["usage_limit", "context", "other", "budget"]);

/** Dot 模式 `event` 通知的参数（RunnerDotEvent）。 */
export const DotEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("turn.started"), turnId: z.string(), uuid: z.string() }),
  z.object({
    type: z.literal("turn.ended"),
    turnId: z.string(),
    status: z.enum(["completed", "interrupted", "failed"]),
    failure: z.object({ kind: TurnFailureKindSchema, message: z.string() }).nullable(),
    costUsd: Num.nullable(),
  }),
  z.object({ type: z.literal("delivered"), uuid: z.string() }),
  z.object({
    type: z.literal("item"),
    turnId: z.string().nullable(),
    item: z.object({
      kind: z.enum(["assistant_text", "reasoning", "tool_call", "tool_result", "builtin_tool"]),
      nativeId: z.string(),
      text: z.string().nullable(),
      tool: z.string().nullable(),
      data: z.unknown(),
    }),
  }),
  z.object({
    type: z.literal("usage.updated"),
    source: z.enum(["assistant", "compact_estimate", "result"]),
    contextTokens: NonNeg.nullable(),
    inputTokens: NonNeg.nullable(),
    outputTokens: NonNeg.nullable(),
    cacheReadTokens: NonNeg.nullable(),
    cacheWriteTokens: NonNeg.nullable(),
    window: NonNeg.nullable(),
    autoCompactThreshold: NonNeg.nullable(),
    costUsd: Num.nullable(),
  }),
  z.object({
    type: z.literal("compaction"),
    trigger: z.enum(["manual", "auto"]),
    ok: z.boolean(),
    preTokens: NonNeg.nullable(),
    postTokensEstimate: NonNeg.nullable(),
    message: z.string().nullable(),
  }),
  z.object({ type: z.literal("hook.requested"), hookRequestId: z.string(), hook: z.literal("session_start_compact"), trigger: z.enum(["manual", "auto"]) }),
  z.object({ type: z.literal("account.updated"), usedPercent: z.number().finite().nonnegative().nullable(), resetsAt: z.string().nullable(), raw: ClaudeQuotaSample }),
  z.object({ type: z.literal("limit.reached"), resetsAt: z.string().nullable(), message: z.string() }),
  z.object({ type: z.literal("retrying"), attempt: NonNeg, maxRetries: NonNeg.nullable(), delayMs: NonNeg.nullable(), errorStatus: Num.nullable() }),
  z.object({
    type: z.literal("check.failed"),
    code: z.enum(["dot_tools_not_locked", "mcp_not_connected"]),
    message: z.string(),
    tools: z.array(z.string()),
  }),
]);
export type DotEvent = z.infer<typeof DotEventSchema>;

/** 每个方法的结果。 */
export const RESULT_SCHEMAS = {
  initialize: InitializeResultSchema,
  probe: ProbeResultSchema,
  "session.open": SessionOpenResultSchema,
  "turn.start": z.null(),
  "turn.steer": SteerResultSchema,
  "turn.interrupt": z.null(),
  "request.respond": z.null(),
  "session.compact": z.null(),
  "session.close": z.null(),
  "session.append": z.null(),
  "hook.respond": z.null(),
  "session.contextUsage": ContextUsageSchema,
  "oneshot.run": OneshotRunResultSchema,
  "answer.prepare": z.object({ ready: z.literal(true) }),
  "answer.run": OneshotRunResultSchema,
} satisfies { [M in RunnerMethod]: z.ZodType<RunnerMethodMap[M]["result"]> };

/** 服务器上的会话的 session.updated 另带账号信息（m7-spec 8.2）；ClaudeSession 拿它定花费来源后去掉。 */
const SessionUpdatedWithAccount = AgentEvent.options
  .find((o) => o.shape.type.value === "session.updated")!
  .extend({ account: RunnerAccountInfoSchema.nullable().optional() });

/** Agent 模式的 `event`：contracts 的 AgentEvent，session.updated 多认一个 account。 */
export const RunnerAgentEventSchema = z.union([SessionUpdatedWithAccount, AgentEvent]);

/** 每种通知的参数。event 直接用 contracts 的 AgentEvent（补上 costUsd、grantsNetwork 的默认值）；Dot 模式的会话换成 DotEventSchema（RunnerRpc 的 eventSchema）。 */
export const NOTIFICATION_SCHEMAS = {
  event: RunnerAgentEventSchema,
  output: OutputDeltaSchema,
  log: RunnerLogSchema,
  "answer.usage": AnswerUsageSchema,
} as const;

// ---------- 类型核对：schema 和 MIT 那边的协议类型互相赋得上 ----------

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type _Checks = [
  Assert<Same<z.infer<typeof InitializeResultSchema>, InitializeResult>>,
  Assert<Same<z.infer<typeof ProbeResultSchema>, ProbeResult>>,
  Assert<Same<z.infer<typeof SessionOpenResultSchema>, SessionOpenResult>>,
  Assert<Same<z.infer<typeof SteerResultSchema>, RunnerSteerResult>>,
  Assert<Same<z.infer<typeof OutputDeltaSchema>, RunnerOutputDelta>>,
  Assert<Same<z.infer<typeof RunnerLogSchema>, RunnerLog>>,
  // runner 发的事件都是合法的 AgentEvent 输入。
  Assert<RunnerAgentEvent extends z.input<typeof RunnerAgentEventSchema> ? true : false>,
  // v2
  Assert<Same<z.infer<typeof ContextUsageSchema>, RunnerContextUsage>>,
  Assert<Same<z.infer<typeof OneshotRunResultSchema>, OneshotRunResult>>,
  Assert<Same<z.infer<typeof DotEventSchema>, RunnerDotEvent>>,
];
