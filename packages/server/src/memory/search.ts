// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆搜索的共用部分（m3-spec 4.2）：切词、FTS5 查询的写法、逐条扫描、片段。
// SqliteStore 用 FTS5 和这里的逐条扫描；内存的实现（FakeHost，D 块）直接用 scanMemories，结果格式一样。
import type { Memory, MemoryType } from "@opendots/contracts";
import { escapeEnvelope } from "@opendots/core";
import type { MemorySearchHit } from "../types.ts";

/** 最多几个词、每个词最多几个字（按 Unicode 码点）。 */
export const MAX_TERMS = 8;
export const MAX_TERM_CHARS = 64;
/** 少于这么多字的词 trigram 查不到，改用逐条扫描。 */
export const FTS_MIN_TERM_CHARS = 3;
/** 逐条扫描最多读几条（每个 Dot 最多 500 条，design 15）。 */
export const SCAN_MAX = 500;
/** 片段：命中位置前后各几个字。 */
export const SNIPPET_CONTEXT = 40;

/** 第 1 步：按空白切开，去掉空的，最多 8 个，每个截到 64 字（按码点截，不截断代理对）。 */
export function searchTerms(query: string): string[] {
  return query
    .split(/\s+/u)
    .filter((t) => t !== "")
    .slice(0, MAX_TERMS)
    .map((t) => {
      const cps = [...t];
      return cps.length > MAX_TERM_CHARS ? cps.slice(0, MAX_TERM_CHARS).join("") : t;
    });
}

/** 控制字符：FTS5 的查询解析器把 U+0000 当成字符串结尾（加了引号也一样，报 unterminated string），其余的也不该交给它。 */
const CONTROL = /\p{Cc}/u;

/**
 * 第 2 步的条件：每个词都 ≥ 3 个码点，而且不含控制字符（含的走逐条扫描，按原样比较，不报错，m3-spec 4.2、场景 70）。
 * 没有词时也算（不会走到查询）。
 */
export function canUseFts(terms: readonly string[]): boolean {
  return terms.every((t) => [...t].length >= FTS_MIN_TERM_CHARS && !CONTROL.test(t));
}

/** FTS5 的查询：每个词包成双引号短语（" 写成 ""），用 AND 连起来。不把查询原样交给 FTS5 语法（*、NEAR、: 都只是字）。 */
export function ftsQuery(terms: readonly string[]): string {
  return terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" AND ");
}

/** 不分大小写的比较：逐个码点转小写再拼起来（不受上下文影响，两边用同一个函数）。 */
function fold(cps: readonly string[]): { text: string; starts: number[] } {
  let text = "";
  const starts: number[] = [];
  for (const c of cps) {
    starts.push(text.length);
    text += c.toLowerCase();
  }
  return { text, starts };
}

function foldText(s: string): string {
  return fold([...s]).text;
}

/**
 * 第 3 步：每个词都出现在标题、描述、正文的某一项里（不分大小写）。整段 toLowerCase 比逐个码点快得多，
 * 只在希腊文词尾的 σ 这类和上下文有关的字上和片段的找法（逐个码点）不同，那时片段退回正文开头。
 */
export function matchesAll(m: Pick<Memory, "title" | "description" | "body">, terms: readonly string[]): boolean {
  const fields = [m.title.toLowerCase(), m.description.toLowerCase(), m.body.toLowerCase()];
  return terms.every((t) => {
    const ft = t.toLowerCase();
    return fields.some((f) => f.includes(ft));
  });
}

/** 在 cps 里找最早出现的那个词：返回码点下标和长度（码点数）；都没有返回 null。 */
function firstHit(cps: readonly string[], terms: readonly string[]): { at: number; len: number } | null {
  const { text, starts } = fold(cps);
  let best: { at: number; len: number } | null = null;
  for (const t of terms) {
    const i = text.indexOf(foldText(t));
    if (i < 0) continue;
    // 折叠后的下标换回码点下标：最后一个起点不大于 i 的码点
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= i) lo = mid;
      else hi = mid - 1;
    }
    if (!best || lo < best.at) best = { at: lo, len: [...t].length };
  }
  return best;
}

/**
 * 第 4 步：片段。依次在正文、描述、标题里找最早出现的词，前后各 40 字，折成一行，被截掉的一头写"…"，再 escapeEnvelope。
 * 按码点截，不会截出半个代理对。一个词都找不到（FTS5 和这里的大小写规则不完全一样）时取正文开头。
 */
export function memorySnippet(m: Pick<Memory, "title" | "description" | "body">, terms: readonly string[]): string {
  for (const field of [m.body, m.description, m.title]) {
    const cps = [...field];
    const hit = firstHit(cps, terms);
    if (hit) return clipAround(cps, hit.at, hit.at + hit.len);
  }
  const cps = [...m.body];
  return clipAround(cps, 0, 0);
}

function clipAround(cps: readonly string[], from: number, to: number): string {
  const start = Math.max(0, from - SNIPPET_CONTEXT);
  const end = Math.min(cps.length, to + SNIPPET_CONTEXT);
  const text = cps.slice(start, end).join("").replace(/\s+/gu, " ").trim();
  return escapeEnvelope(`${start > 0 ? "…" : ""}${text}${end < cps.length ? "…" : ""}`);
}

/**
 * 逐条扫描（第 3 步）：live 记忆按更新时间倒序（调用方给的就是这个顺序，最多 500 条），
 * 每个词都命中的取前 limit 条。type 给了时只看这一类。
 */
export function scanMemories(live: readonly Memory[], terms: readonly string[], opts: { type?: MemoryType; limit: number }): MemorySearchHit[] {
  const limit = Math.max(0, Math.floor(opts.limit));
  const out: MemorySearchHit[] = [];
  if (terms.length === 0 || limit === 0) return out;
  for (const m of live) {
    if (out.length >= limit) break;
    if (m.status !== "live" || (opts.type && m.type !== opts.type)) continue;
    if (matchesAll(m, terms)) out.push({ memory: m, snippet: memorySnippet(m, terms) });
  }
  return out;
}
