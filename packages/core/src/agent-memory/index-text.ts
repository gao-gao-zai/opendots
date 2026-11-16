// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆索引（m3-spec 4.4）：系统提示词、dot_memory_index、网页的"Dot 看到的索引"三处共用，保证一样。
// 归 A 块。日期一律是本地日期（平台进程的时区），和批次的时间、状态板的生成时间、日花费的"今天"一样（见 localDay）。
import { MEMORY_DESCRIPTION_MAX, MEMORY_TITLE_MAX, type Memory, type MemoryOrigin, type Settings } from "@opendots/contracts";
import { localDate } from "../cost.ts";
import { escapeEnvelope } from "../envelope.ts";
import { oneLine } from "../handlers/helpers.ts";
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

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * ISO 时间在本地的日期 `YYYY-MM-DD`。平台写给 Dot 的时间都是本地时间：批次头（`localTimeWithOffset`）、
 * 状态板的生成时间、日花费的"今天"（cost.ts 的 localDate），记忆的文件头也写本地时间（m3-spec 3.2 的例子带 +08:00）。
 * 索引里写 UTC 日期的话，东八区早上 8 点前改的记忆会显示成前一天，和批次头的日期对不上。
 */
export function localDay(iso: string): string {
  return localDate(Date.parse(iso));
}

/** ISO 时间在本地的 `YYYY-MM-DD HH:MM`（撤销的理由"撤销 mwr_…（<时间>）"等平台写的文字用）。 */
export function localMinute(iso: string): string {
  const d = new Date(Date.parse(iso));
  return `${localDay(iso)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 索引里的一行（4.4）：`- mem_… [preference] 标题 — 描述（更新 2026-11-17）`，来源不是 self、user 的行尾加来源。
 * 仓库里的 index.md 也用它（3.3）。标题和描述折成一行（D-208：以前存下的、没经过单行核对的也折）、转义信封标记；
 * 日期是 updatedAt 的本地日期（localDay）。
 */
export function formatMemoryLine(m: Pick<Memory, "id" | "type" | "title" | "description" | "origin" | "updatedAt">): string {
  const title = escapeEnvelope(oneLine(m.title, MEMORY_TITLE_MAX));
  const description = escapeEnvelope(oneLine(m.description, MEMORY_DESCRIPTION_MAX));
  return `- ${m.id} [${m.type}] ${title} — ${description}（更新 ${localDay(m.updatedAt)}）` + (ORIGIN_NOTE[m.origin] ?? "");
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
  // 使用次数一次查出来（每条一次 get 的话，500 条就是 500 次查询）。
  const lastUsed = new Map<string, string>();
  for (const u of view.find("memoryUsage", { dotId })) if (u.lastUsedAt) lastUsed.set(u.id, u.lastUsedAt);
  const recent = (m: Memory): string => {
    const used = lastUsed.get(m.id) ?? null;
    return used !== null && used > m.createdAt ? used : m.createdAt;
  };
  const sorted = [...all].sort((a, b) => {
    const ra = recent(a);
    const rb = recent(b);
    if (ra !== rb) return ra < rb ? 1 : -1;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    // 时间都相同（同一条命令里写的）：按编号倒序，SQLite 和内存的读模型排出来一样。
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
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
