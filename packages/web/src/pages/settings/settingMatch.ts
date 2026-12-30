// SPDX-License-Identifier: GPL-3.0-or-later
const MAX_QUERY = 128;
const MAX_TERMS = 12;
const MAX_FIELD = 1024;

function compact(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]+/gu, "");
}

function field(text: string): { text: string; words: string[] } {
  const normalized = text.slice(0, MAX_FIELD).normalize("NFKC").toLowerCase();
  return { text: compact(normalized), words: normalized.match(/[a-z0-9]+/g) ?? [] };
}

type Field = ReturnType<typeof field>;

/** Levenshtein 距离 1，另接受一次相邻交换；线性扫描，不建立距离矩阵。 */
function oneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (i === a.length) return b.length === a.length + 1;
  if (a.length === b.length) {
    return a.slice(i + 1) === b.slice(i + 1)
      || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  }
  return a.length > b.length
    ? a.slice(i + 1) === b.slice(i)
    : a.slice(i) === b.slice(i + 1);
}

/** 中文跳字只允许较短跨度，避免长文中零散出现的字拼成命中。 */
function chineseSubsequence(query: string, text: string): boolean {
  if (query.length < 2 || !/^\p{Script=Han}+$/u.test(query)) return false;
  for (let start = text.indexOf(query[0]!); start >= 0; start = text.indexOf(query[0]!, start + 1)) {
    let at = start + 1;
    let matched = 1;
    const end = Math.min(text.length, start + query.length * 4);
    while (at < end && matched < query.length) {
      if (text[at] === query[matched]) matched++;
      at++;
    }
    if (matched === query.length) return true;
  }
  return false;
}

function matchTerm(query: string, candidate: Field): number | null {
  const text = candidate.text;
  if (!text) return null;
  if (text === query) return 1000;

  // 一个英文字母不作前缀/包含搜索；两个字母只匹配英文词首。
  const shortEnglish = /^[a-z0-9]{1,2}$/.test(query);
  if (shortEnglish) {
    if (candidate.words.includes(query)) return 950;
    return query.length === 2 && candidate.words.some((word) => word.startsWith(query)) ? 800 : null;
  }

  if (text.startsWith(query)) return 800;
  if (text.includes(query)) return 600;
  if (chineseSubsequence(query, text)) return 400;

  // 短英文不纠错；只比较完整英文词，避免把长文本的某一片段误当拼错。
  if (/^[a-z]{5,}$/.test(query) && candidate.words.some((word) => oneEdit(query, word))) return 250;
  return null;
}

/**
 * 本地设置搜索，分数越大越相关，null 表示未命中。
 * 空格分词采用 AND，可跨名称、别名和页面名，但至少一词须命中名称或别名。
 * 查询最长 128 字符 / 12 词；每个字段取前 1024 字符，别名和上下文各取前 64 项。
 */
export function settingMatch(
  query: string,
  label: string,
  aliases: readonly string[] = [],
  context: readonly string[] = [],
): number | null {
  if (query.length > MAX_QUERY) return null;
  const normalized = query.normalize("NFKC").toLowerCase().trim();
  const terms = normalized.split(/\s+/).map(compact).filter(Boolean);
  if (!terms.length || terms.length > MAX_TERMS) return null;

  const names = [field(label), ...aliases.slice(0, 64).map(field)];
  const contexts = context.slice(0, 64).map(field);
  let score = 0;
  let ownMatch = false;
  for (const term of terms) {
    let best: number | null = null;
    for (let i = 0; i < names.length; i++) {
      const value = matchTerm(term, names[i]!);
      if (value !== null) best = Math.max(best ?? 0, value - (i === 0 ? 0 : 20));
    }
    if (best !== null) ownMatch = true;
    for (const candidate of contexts) {
      const value = matchTerm(term, candidate);
      if (value !== null) best = Math.max(best ?? 0, value / 10);
    }
    if (best === null) return null;
    score += best;
  }
  if (!ownMatch) return null;
  // 同一字段能覆盖整句时略微优先于分散在多个字段的命中。
  const phrase = compact(normalized);
  if (terms.length > 1 && names.some((name) => name.text.includes(phrase))) score += 40;
  return score / terms.length;
}
