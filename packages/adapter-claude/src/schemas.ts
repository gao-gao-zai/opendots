// SPDX-License-Identifier: GPL-3.0-or-later
// runner 发来的每条消息的 zod 校验（m4-spec 5.1）。协议的 TS 类型在 claude-runner/src/protocol.ts（MIT），
// 这里的 schema 和它逐项对应；对不上时编译不过（见文件末尾的类型核对）。
import { AgentEvent } from "@opendots/contracts";
import type {
  InitializeResult,
  ProbeResult,
  RunnerAgentEvent,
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
  runnerVersion: z.string(),
  sdkVersion: z.string().nullable(),
  cliVersion: z.string().nullable(),
});

export const ProbeResultSchema = z.object({
  models: z.array(z.object({ id: z.string(), displayName: z.string().nullable(), efforts: z.array(z.string()) })),
  apiKeySource: z.string().nullable(),
  tokenSource: z.string().nullable(),
  authenticated: z.boolean(),
  message: z.string().nullable(),
});

export const SessionOpenResultSchema = z.object({ nativeThreadId: z.string().min(1) });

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
} satisfies { [M in RunnerMethod]: z.ZodType<RunnerMethodMap[M]["result"]> };

/** 每种通知的参数。event 直接用 contracts 的 AgentEvent（补上 costUsd、grantsNetwork 的默认值）。 */
export const NOTIFICATION_SCHEMAS = {
  event: AgentEvent,
  output: OutputDeltaSchema,
  log: RunnerLogSchema,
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
  Assert<RunnerAgentEvent extends z.input<typeof AgentEvent> ? true : false>,
];
