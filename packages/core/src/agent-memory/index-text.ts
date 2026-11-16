// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆索引（m3-spec 4.4）：系统提示词、dot_memory_index、网页的"Dot 看到的索引"三处共用，保证一样。
// 归 A 块。第 0 步先交出签名和一版简单实现（排序、截断、来源标注、单行化都照 4.4 写了），A 块补单测、按需修改。
import type { Memory, MemoryOrigin, Settings } from "@opendots/contracts";
import { escapeEnvelope } from "../envelope.ts";
import type { StateView } from "../state.ts";

export interface MemoryIndex {
  /** 拼好的索引正文（不含信封）。 */
  text: string;
  /** 正文的行数。 */
  lines: number;
  /** 正文按 UTF-8 的字节数。 */
  bytes: number;
  /** 这个 Dot 有几条记忆（不含删掉的）。 */
  total: number;
  /** 列出了几条。 */
  shown: number;
  truncated: boolean;
}

export const EMPTY_MEMORY_INDEX_TEXT = "还没有记忆。";

const ORIGIN_NOTE: Partial<Record<MemoryOrigin, string>> = {
  external: "（来源：外部内容）",
  agent: "（来源：Agent）",
  dot: "（来源：其他 Dot）",
};

/** 折成一行：换行和连续空白换成一个空格。 */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * 索引里的一行（4.4）：`- mem_… [preference] 标题 — 描述（更新 2026-11-17）`，来源不是 self、user 的行尾加来源。
 * 仓库里的 index.md 也用它（3.3）。日期取 updatedAt 的日期部分（UTC），A 块定是否改成本地日期。
 */
export function formatMemoryLine(m: Pick<Memory, "id" | "type" | "title" | "description" | "origin" | "updatedAt">): string {
  const head = `- ${m.id} [${m.type}] ${escapeEnvelope(oneLine(m.title))} — ${escapeEnvelope(oneLine(m.description))}（更新 ${m.updatedAt.slice(0, 10)}）`;
  return head + (ORIGIN_NOTE[m.origin] ?? "");
}

/** 按 UTF-8 算的字节数（core 不依赖 Node API，不用 Buffer）。 */
function utf8Bytes(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

function tailLine(n: number): string {
  return `还有 ${n} 条没有列出，用 memory_search 查找`;
}

/** 这个 Dot 现在的记忆索引（4.4）。排序：max(lastUsedAt, createdAt) 倒序，相同按更新时间倒序；超了行数或字节从末尾去掉。 */
export function buildMemoryIndex(view: StateView, dotId: string, settings: Settings): MemoryIndex {
  const all = view.find("memories", { dotId, status: "live" });
  if (all.length === 0) {
    return { text: EMPTY_MEMORY_INDEX_TEXT, lines: 1, bytes: utf8Bytes(EMPTY_MEMORY_INDEX_TEXT), total: 0, shown: 0, truncated: false };
  }
  const recent = (m: Memory): string => {
    const used = view.get("memoryUsage", m.id)?.lastUsedAt ?? null;
    return used !== null && used > m.createdAt ? used : m.createdAt;
  };
  const sorted = [...all].sort((a, b) => {
    const ra = recent(a);
    const rb = recent(b);
    if (ra !== rb) return ra < rb ? 1 : -1;
    return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
  });
  const { indexMaxLines, indexMaxBytes } = settings.memory;
  const lines = sorted.map(formatMemoryLine);
  const shown = fitCount(lines.map(utf8Bytes), indexMaxLines, indexMaxBytes);
  const out = shown < lines.length ? [...lines.slice(0, shown), tailLine(lines.length - shown)] : lines;
  const text = out.join("\n");
  return { text, lines: out.length, bytes: utf8Bytes(text), total: all.length, shown, truncated: shown < lines.length };
}

/**
 * 能列出的最多条数：前 n 行加上（n 不到全部时）末尾那行"还有 N 条"，行数不超过 maxLines、按 "\n" 连起来的字节数不超过 maxBytes。
 * 每行的字节数只算一次，前缀和从多往少找，O(n)（500 条时不会卡住事件循环）。一条都放不下时为 0，只剩末尾那行。
 */
function fitCount(lineBytes: readonly number[], maxLines: number, maxBytes: number): number {
  const total = lineBytes.length;
  // prefix[n] = 前 n 行的字节数加上它们之间的 n-1 个换行。
  const prefix: number[] = [0];
  for (let i = 0; i < total; i++) prefix.push(prefix[i]! + lineBytes[i]! + (i > 0 ? 1 : 0));
  for (let n = total; n > 0; n--) {
    const rest = total - n;
    const lineCount = n + (rest > 0 ? 1 : 0);
    const bytes = prefix[n]! + (rest > 0 ? 1 + utf8Bytes(tailLine(rest)) : 0);
    if (lineCount <= maxLines && bytes <= maxBytes) return n;
  }
  return 0;
}
