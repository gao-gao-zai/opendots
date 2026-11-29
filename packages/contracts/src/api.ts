// SPDX-License-Identifier: GPL-3.0-or-later
// REST API 的约定（m1-spec 7.1、7.2）。请求体大多直接复用命令的 payload。
import { z } from "zod";

export const AgentHostEnvironmentView = z.object({
  agentId: z.string(),
  environmentGeneration: z.number().int().positive(),
  state: z.enum(["preparing", "ready", "cleaning", "cleaned", "missing", "invalid"]),
  path: z.string().nullable(),
  workPath: z.string().nullable(),
  outputPath: z.string().nullable(),
  bytes: z.number().nonnegative().nullable(),
  error: z.string().nullable(),
  /**
   * 里程碑 7（m7-spec 11.2、13.2）：服务器上的电脑任务，这台服务器现在连不上时是它的名字（路径、占用这时为 null，
   * state 照实体快照）；本机的、连着的为 null。老的服务端不带。
   */
  unreachableMachine: z.string().nullable().optional(),
});
export type AgentHostEnvironmentView = z.infer<typeof AgentHostEnvironmentView>;

export const ErrorCode = z.enum([
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "rejected",
  "invalid_state",
  "limit_exceeded",
  "internal",
  // 里程碑 5（m5-spec 10.8、5.4、13.3）：密钥库锁定、等你确认搬家、维护中（423、423、503）；忙（429）；口令错（403）；
  // 令牌无效（401，带 WWW-Authenticate）；只能在网页上做（403）。
  "locked",
  "confirm_move",
  "maintenance",
  "busy",
  "wrong_passphrase",
  "invalid_token",
  "web_only",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ApiError = z.object({
  error: z.object({ code: ErrorCode, message: z.string(), details: z.unknown().optional() }),
});
export type ApiError = z.infer<typeof ApiError>;

export const CommandResponse = z.object({
  commandId: z.string(),
  sequence: z.number().int(),
  result: z.unknown().optional(),
});
export type CommandResponse = z.infer<typeof CommandResponse>;

/** 决策函数拒绝命令时用的错误（被拒绝的命令只写回执，7.1）。 */
export class CommandRejected extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "CommandRejected";
    this.code = code;
    this.details = details;
  }
}

export const Page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

/** SSE 帧（7.3）。 */
export type SseFrame =
  | { kind: "event"; id: number; data: unknown }
  | { kind: "output"; data: { agentId: string; itemId: string; chunk: string; stream: string } }
  | { kind: "resync"; data: { sequence: number } }
  | { kind: "synchronized"; data: { sequence: number } };
