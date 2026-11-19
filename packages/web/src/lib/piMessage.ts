// SPDX-License-Identifier: GPL-3.0-or-later
// 把数据库里原样存下的 pi 消息（DotMessage.message）整理成便于显示的结构。
// 消息是 unknown，逐个字段防御性地读；认不出的内容块保留为 JSON。
import type { DotMessage } from "@opendots/contracts";

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; redacted: boolean }
  | { type: "toolCall"; id: string; name: string; args: unknown; argsError: string | null }
  | { type: "image"; mimeType: string }
  | { type: "unknown"; raw: unknown };

export interface ViewMessage {
  ordinal: number;
  messageId: string;
  role: string;
  excluded: boolean;
  createdAt: string;
  blocks: Block[];
  /** assistant：结束原因和错误。 */
  stopReason: string | null;
  errorMessage: string | null;
  model: string | null;
  /** toolResult：对应的工具调用。 */
  toolCallId: string | null;
  toolName: string | null;
  isError: boolean;
  /** 外部大脑自己压缩的标记消息（m5-spec 2.9：role=system，带 opendots.brainCompaction，excluded）。 */
  brainCompaction: boolean;
}

function rec(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function toBlock(raw: unknown): Block {
  const b = rec(raw);
  switch (b.type) {
    case "text":
      return { type: "text", text: str(b.text) ?? "" };
    case "thinking":
      return { type: "thinking", text: str(b.thinking) ?? "", redacted: b.redacted === true };
    case "toolCall":
      return {
        type: "toolCall",
        id: str(b.id) ?? "",
        name: str(b.name) ?? "?",
        args: b.arguments ?? {},
        argsError: str(b.argumentsError),
      };
    case "image":
      return { type: "image", mimeType: str(b.mimeType) ?? "image" };
    default:
      return { type: "unknown", raw };
  }
}

function toBlocks(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.map(toBlock);
  if (content === undefined || content === null) return [];
  return [{ type: "unknown", raw: content }];
}

export function toViewMessage(m: DotMessage): ViewMessage {
  const msg = rec(m.message);
  const role = str(msg.role) ?? m.role;
  return {
    ordinal: m.ordinal,
    messageId: m.messageId,
    role,
    excluded: m.excluded,
    createdAt: m.createdAt,
    blocks: toBlocks(msg.content),
    stopReason: str(msg.stopReason),
    errorMessage: str(msg.errorMessage),
    model: str(msg.model),
    toolCallId: str(msg.toolCallId),
    toolName: str(msg.toolName),
    isError: msg.isError === true,
    brainCompaction: rec(msg.opendots).brainCompaction === true,
  };
}

/** 消息的纯文字（text 块拼起来）。 */
export function textOf(m: ViewMessage): string {
  return m.blocks
    .filter((b): b is Extract<Block, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

export interface TranscriptEntry {
  message: ViewMessage;
  /** assistant 消息里各个工具调用的结果，按 toolCallId。 */
  results: Record<string, ViewMessage>;
}

/**
 * 按顺序排好对话，把工具结果挂到发起它的 assistant 消息下面。
 * 找不到对应调用的工具结果单独成一条。
 */
export function buildTranscript(messages: readonly DotMessage[]): TranscriptEntry[] {
  const sorted = [...messages].sort((a, b) => a.ordinal - b.ordinal);
  const entries: TranscriptEntry[] = [];
  const owner = new Map<string, TranscriptEntry>();
  for (const m of sorted) {
    const view = toViewMessage(m);
    if (view.role === "toolResult" && view.toolCallId) {
      const parent = owner.get(view.toolCallId);
      if (parent && !(view.toolCallId in parent.results)) {
        parent.results[view.toolCallId] = view;
        continue;
      }
    }
    const entry: TranscriptEntry = { message: view, results: {} };
    entries.push(entry);
    if (view.role === "assistant") {
      for (const b of view.blocks) if (b.type === "toolCall" && b.id) owner.set(b.id, entry);
    }
  }
  return entries;
}
