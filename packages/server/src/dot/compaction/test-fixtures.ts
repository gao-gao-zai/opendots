// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩引擎单测共用的小工具：拼 DotMessage、批次、助手消息、工具结果。只给测试用。
import type { DotMessage } from "@opendots/contracts";
import { renderItem } from "@opendots/core";
import type { DeliverySource } from "@opendots/contracts";
import { localTimeWithOffset } from "../batch.ts";

export const NONCE = "abcd2345";
export const T0 = Date.parse("2026-11-17T01:00:00.000Z");

export function at(ordinal: number): string {
  return localTimeWithOffset(T0 + ordinal * 1000);
}

export interface ItemSpec {
  source: DeliverySource;
  kind: string;
  text: string;
  attrs?: Record<string, string>;
}

export function batchText(items: readonly ItemSpec[], when: string, nonce = NONCE): string {
  const parts = [`<<od:${nonce}:batch ${when}>>`];
  for (const it of items) parts.push(renderItem(nonce, it.source, it.kind, it.attrs ?? {}, it.text));
  parts.push(`<<od:${nonce}:end>>`);
  return parts.join("\n");
}

export function userBatch(items: readonly ItemSpec[], ts = T0): Record<string, unknown> {
  return { role: "user", content: [{ type: "text", text: batchText(items, localTimeWithOffset(ts)) }], timestamp: ts };
}

export function systemBatch(items: readonly ItemSpec[], ts = T0): Record<string, unknown> {
  return { role: "system", content: batchText(items, localTimeWithOffset(ts)), timestamp: ts };
}

export function userSays(text: string, ts = T0): Record<string, unknown> {
  return userBatch([{ source: "user", kind: "user_message", text }], ts);
}

export function usage(input = 100, output = 20): Record<string, unknown> {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
  };
}

export function assistantSays(text: string, ts = T0, extra: unknown[] = []): Record<string, unknown> {
  return {
    role: "assistant",
    content: [...extra, { type: "text", text }],
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage: usage(),
    stopReason: "stop",
    timestamp: ts,
  };
}

export function assistantCalls(calls: { id: string; name: string; args?: Record<string, unknown> }[], ts = T0, text?: string): Record<string, unknown> {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args ?? {} })),
    ],
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage: usage(),
    stopReason: "toolUse",
    timestamp: ts,
  };
}

export function toolResult(id: string, toolName: string, text: string, ts = T0, isError = false): Record<string, unknown> {
  return { role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }], details: { raw: text }, isError, timestamp: ts };
}

/** 一串消息编成 DotMessage，序号从 0 起，role 照消息本身。 */
export function session(messages: readonly Record<string, unknown>[], x: { excluded?: number[]; sessionId?: string } = {}): DotMessage[] {
  return messages.map((message, ordinal) => ({
    dotId: "dot_self",
    sessionId: x.sessionId ?? "dse_old",
    ordinal,
    messageId: `dmsg_${ordinal}`,
    role: String(message.role),
    excluded: x.excluded?.includes(ordinal) ?? false,
    createdAt: new Date(T0 + ordinal * 1000).toISOString(),
    message,
    board: null,
  }));
}

export function textOf(message: unknown): string {
  const m = message as { content: string | { type: string; text?: string }[] };
  if (typeof m.content === "string") return m.content;
  return m.content.map((p) => p.text ?? "").join("\n");
}
