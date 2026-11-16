// SPDX-License-Identifier: GPL-3.0-or-later
// 从已经拼好的消息里认出信封条目（m1-spec 3.3）。压缩要从旧会话的消息里找用户原话、上一份摘要、种子各项（m3-spec 7.6），
// 也要把种子的各项插进第一批的最前面。只认带这个会话信封标记的整行标记：外部内容看不到标记（D-135），
// 来源不是 user 的正文里 `<<od:` 已经转义，伪造不了边界。
import type { DeliverySource } from "@opendots/contracts";

/** 一个条目：头里的 source、kind、其他属性，和正文。`start`/`end` 是它（头加正文）在原文里的位置。 */
export interface ParsedItem {
  source: DeliverySource | string;
  kind: string;
  attrs: Record<string, string>;
  body: string;
  start: number;
  end: number;
}

export interface ParsedEnvelope {
  /** 一批的头 `<<od:<nonce>:batch <时间>>>` 里的时间；文字不是以批的头开头的为 null。 */
  batchAt: string | null;
  /** 批的头那一行的结尾位置（含换行）；没有批的头为 0。 */
  headerEnd: number;
  items: ParsedItem[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseAttrs(rest: string): { source: string; kind: string; attrs: Record<string, string> } {
  const attrs: Record<string, string> = {};
  let source = "";
  let kind = "";
  for (const tok of rest.split(" ")) {
    if (!tok) continue;
    const eq = tok.indexOf("=");
    if (eq <= 0) continue;
    const k = tok.slice(0, eq);
    const v = tok.slice(eq + 1);
    if (k === "source") source = v;
    else if (k === "kind") kind = v;
    else attrs[k] = v;
  }
  return { source, kind, attrs };
}

/**
 * 认出文字里的信封条目。条目头是独占一行的 `<<od:<nonce>:item source=… kind=… …>>`，正文到下一个标记（条目头、
 * `<<od:<nonce>:end>>`、批的头）前面那个换行为止，和 renderBatch、wrapToolContent 的拼法对应。
 */
export function parseEnvelope(text: string, nonce: string): ParsedEnvelope {
  const n = escapeRegExp(nonce);
  const marker = new RegExp(`^<<od:${n}:(item ([^\\n]*)|end|batch ([^\\n]*))>>$`, "gm");
  const marks: { index: number; lineEnd: number; type: "item" | "end" | "batch"; rest: string }[] = [];
  for (const m of text.matchAll(marker)) {
    const type = m[1]!.startsWith("item ") ? "item" : m[1] === "end" ? "end" : "batch";
    marks.push({ index: m.index, lineEnd: m.index + m[0].length, type, rest: m[2] ?? m[3] ?? "" });
  }
  let batchAt: string | null = null;
  let headerEnd = 0;
  const first = marks[0];
  if (first && first.type === "batch" && first.index === 0) {
    batchAt = first.rest;
    headerEnd = Math.min(text.length, first.lineEnd + 1);
  }
  const items: ParsedItem[] = [];
  for (let i = 0; i < marks.length; i++) {
    const mk = marks[i]!;
    if (mk.type !== "item") continue;
    const next = marks[i + 1];
    const bodyStart = Math.min(text.length, mk.lineEnd + 1);
    // 正文到下一个标记前面的换行；没有下一个标记就到文字末尾。
    const end = next ? Math.max(bodyStart, next.index - 1) : text.length;
    const { source, kind, attrs } = parseAttrs(mk.rest);
    items.push({ source, kind, attrs, body: text.slice(bodyStart, end), start: mk.index, end });
  }
  return { batchAt, headerEnd, items };
}

/** 一条 pi 消息里的文字：user 的文字段落按换行拼起来，system 的 content；其他角色返回 null。 */
export function messageText(message: unknown): string | null {
  const m = message as { role?: unknown; content?: unknown } | null;
  if (!m || (m.role !== "user" && m.role !== "system")) return null;
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return null;
  return m.content
    .filter((p): p is { type: "text"; text: string } => !!p && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string")
    .map((p) => p.text)
    .join("\n");
}
