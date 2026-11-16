// SPDX-License-Identifier: GPL-3.0-or-later
// 解析信封（m1-spec 3.3）：把 Dot 对话里拼好的一批投递拆回一条条条目，按来源和种类显示成卡片。
// 只认带本会话标记 <nonce> 的分隔行；正文里伪造的分隔行（标记不对，或已被转义）原样当作正文。

export interface EnvelopeItem {
  source: string;
  kind: string;
  /** 除 source、kind 之外的属性，比如 agent、work_order。 */
  attrs: Record<string, string>;
  text: string;
}

export interface ParsedEnvelope {
  nonce: string;
  /** batch 行上的时间；工具结果里包起来的内容没有 batch 行。 */
  batchAt: string | null;
  items: EnvelopeItem[];
  /** 第一行分隔行之前、end 之后的多余文字（正常情况下为空）。 */
  before: string;
  after: string;
}

const NONCE_ANY = "[a-z0-9]{4,32}";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function markerRegExp(nonce: string | null): RegExp {
  const n = nonce ? escapeRegExp(nonce) : NONCE_ANY;
  return new RegExp(`^<<od:(${n}):(batch|item|end)(?: ([^\\n]*?))?>>[ \\t]*$`, "gm");
}

/** `source=agent kind=agent_report agent=ag_x` → 属性表。值里不会有空白（拼信封时已替换成 _）。 */
export function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const tok of s.split(/\s+/)) {
    if (!tok) continue;
    const eq = tok.indexOf("=");
    if (eq <= 0) continue;
    out[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  return out;
}

/** 来源不是 user 的正文里，`<<od:` 被转义成了 `<\<od:`；显示时还原。 */
export function unescapeEnvelope(text: string): string {
  return text.replaceAll("<\\<od:", "<<od:");
}

function trimBody(s: string): string {
  let out = s;
  if (out.startsWith("\r\n")) out = out.slice(2);
  else if (out.startsWith("\n")) out = out.slice(1);
  if (out.endsWith("\r\n")) out = out.slice(0, -2);
  else if (out.endsWith("\n")) out = out.slice(0, -1);
  return out;
}

/**
 * 解析一段信封文字。`nonce` 为空时接受任意标记，但整段必须用同一个。
 * 没有任何条目分隔行时返回 null（调用方按普通文字显示）。
 */
export function parseEnvelope(text: string, nonce?: string | null): ParsedEnvelope | null {
  const re = markerRegExp(nonce ?? null);
  type Marker = { start: number; end: number; nonce: string; tag: string; rest: string };
  const markers: Marker[] = [];
  let first: string | null = null;
  for (const m of text.matchAll(re)) {
    const n = m[1] ?? "";
    if (first === null) first = n;
    else if (n !== first) continue;
    markers.push({ start: m.index, end: m.index + m[0].length, nonce: n, tag: m[2] ?? "", rest: m[3] ?? "" });
  }
  if (!markers.some((m) => m.tag === "item")) return null;

  const items: EnvelopeItem[] = [];
  let batchAt: string | null = null;
  let afterStart = text.length;
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i]!;
    const next = markers[i + 1];
    const bodyRaw = text.slice(m.end, next ? next.start : text.length);
    if (m.tag === "batch") {
      if (batchAt === null) batchAt = m.rest.trim() || null;
    } else if (m.tag === "item") {
      const attrs = parseAttrs(m.rest);
      const source = attrs.source ?? "unknown";
      const kind = attrs.kind ?? "unknown";
      delete attrs.source;
      delete attrs.kind;
      const body = trimBody(bodyRaw);
      items.push({ source, kind, attrs, text: source === "user" ? body : unescapeEnvelope(body) });
    } else if (m.tag === "end") {
      afterStart = m.end;
      break;
    }
  }
  const firstMarker = markers[0]!;
  return {
    nonce: firstMarker.nonce,
    batchAt,
    items,
    before: text.slice(0, firstMarker.start).trim(),
    after: afterStart < text.length ? text.slice(afterStart).trim() : "",
  };
}

/** 一段文字拆成的部分：信封外面的文字，或者一个信封（到它的 end 标记为止）。 */
export type EnvelopePart = { type: "text"; text: string } | { type: "envelope"; parsed: ParsedEnvelope };

/**
 * 工具结果可能是好几段：平台写的文字和一个个包好的条目交替出现，每个条目各自带 end 标记
 * （server/src/dot/read-tools.ts 的分段输出，比如 work_order_read、info_read）。parseEnvelope 只认第一个 end，
 * 后面的条目会带着分隔行原样当文字显示，所以这里按 end 逐段切开、各自解析。整段必须用同一个标记；
 * 没有任何条目时返回 null（调用方按普通文字显示）。
 */
export function parseEnvelopeParts(text: string, nonce?: string | null): EnvelopePart[] | null {
  const parts: EnvelopePart[] = [];
  let rest = text;
  let used = nonce ?? null;
  while (rest) {
    const p = parseEnvelope(rest, used);
    if (!p) {
      const t = rest.trim();
      if (t) parts.push({ type: "text", text: t });
      break;
    }
    used = p.nonce;
    if (p.before) parts.push({ type: "text", text: p.before });
    parts.push({ type: "envelope", parsed: { ...p, before: "", after: "" } });
    rest = p.after;
  }
  return parts.some((x) => x.type === "envelope") ? parts : null;
}

/**
 * 工具结果里合法的条目来源：core 的 wrapToolContent 只包 external、agent，read-tools 的分段只包 dot、agent、external。
 * source=user（你说的话）和 source=platform 只会出现在送进 Dot 的批次里，不会出现在工具结果里。
 */
const TOOL_RESULT_SOURCES: ReadonlySet<string> = new Set(["agent", "dot", "external"]);

/**
 * 拆开一条工具结果。出现了工具结果里不该有的来源（比如工具把 Dot 自己写的参数原样带回来，里面伪造了一个
 * source=user 的条目）就整段不认，返回 null，调用方按原文显示：不能把它显示成"来自你"的卡片。
 */
export function parseToolResult(text: string, nonce?: string | null): EnvelopePart[] | null {
  const parts = parseEnvelopeParts(text, nonce);
  if (!parts) return null;
  const forged = parts.some((p) => p.type === "envelope" && p.parsed.items.some((i) => !TOOL_RESULT_SOURCES.has(i.source)));
  return forged ? null : parts;
}
