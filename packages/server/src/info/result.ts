// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集结果的文字版和截断（m2-spec 4.5）。投给 Dot 的按 resultMaxChars 截断由决策函数做；运行器只在结果特别大时
// 按存储上限截（runner.ts 的 INFO_RESULT_STORE_MAX_CHARS），没截断的全文另存（files.ts）。
import type { InfoResult } from "@opendots/contracts";

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  return max <= 1 ? s.slice(0, Math.max(0, max)) : `${s.slice(0, max - 1)}…`;
}

type Finding = InfoResult["findings"][number];
type Source = InfoResult["sources"][number];

const SOURCE_KIND = { url: "网页", file: "文件", mcp: "MCP" } as const;
const FINDINGS_HEAD = "发现：\n";
const SOURCES_HEAD = "来源：\n";
const GAPS_HEAD = "没查到的：\n";

// 文字版的每一部分。renderInfoResultText 和 fitInfoResult 的字数核算共用这几个函数，两边不会对不上。
const summaryPart = (summary: string) => `结论：\n${summary.trim() || "（没有写结论）"}`;
function findingLine(f: Finding, i: number): string {
  const refs = f.sourceRefs.length > 0 ? `（来源 ${f.sourceRefs.map((n) => `[${n}]`).join("")}）` : "（没有注明来源）";
  return `${i + 1}. ${f.claim.trim()}${refs}`;
}
const sourceLine = (s: Source) => `[${s.n}] ${s.title.trim() || "（无标题）"} — ${s.ref}（${SOURCE_KIND[s.kind]}）`;
const gapLine = (g: string) => `- ${g.trim()}`;

/** 结果的文字版：结论、发现（注明来源编号）、来源、没查到的。 */
export function renderInfoResultText(r: InfoResult): string {
  const parts: string[] = [summaryPart(r.summary)];
  if (r.findings.length > 0) parts.push(`${FINDINGS_HEAD}${r.findings.map(findingLine).join("\n")}`);
  if (r.sources.length > 0) parts.push(`${SOURCES_HEAD}${r.sources.map(sourceLine).join("\n")}`);
  if (r.gaps.length > 0) parts.push(`${GAPS_HEAD}${r.gaps.map(gapLine).join("\n")}`);
  return parts.join("\n\n");
}

/** 文字版里一个列表部分的字数：标题、每行、行间的换行，和前面那部分之间的空行。没有项时整个部分不出现。 */
class SectionSize<T> {
  readonly items: T[] = [];
  private chars = 0;
  private readonly head: string;
  private readonly lineLen: (item: T, index: number) => number;
  constructor(head: string, lineLen: (item: T, index: number) => number) {
    this.head = head;
    this.lineLen = lineLen;
  }
  get size(): number {
    return this.items.length === 0 ? 0 : 2 + this.head.length + this.chars + this.items.length - 1;
  }
  /** 加在末尾之后的字数（不真的加）。 */
  sizeWith(item: T): number {
    const line = this.lineLen(item, this.items.length);
    return this.items.length === 0 ? 2 + this.head.length + line : this.size + 1 + line;
  }
  push(item: T): void {
    this.chars += this.lineLen(item, this.items.length);
    this.items.push(item);
  }
  /** 去掉满足条件的项，字数重算（来源用：每行的字数和位置无关）。 */
  removeWhere(drop: (item: T) => boolean): void {
    const keep = this.items.filter((x) => !drop(x));
    this.items.length = 0;
    this.chars = 0;
    for (const x of keep) this.push(x);
  }
}

/**
 * 截到文字版不超过 maxChars：结论优先（最多占一半），然后按顺序放发现、发现引用的来源、其余来源、没查到的，
 * 放不下的项截短或丢掉。截过的 truncated 记 true。
 * 字数按部分累加，不每放一项就重新拼一遍全文：结果的存储上限是 20 万字（runner.ts），
 * 模型交回几万条很短的发现时，每项重拼一次是平方级的，会把整个平台的事件循环卡住几十秒。
 */
export function fitInfoResult(r: InfoResult, maxChars: number): InfoResult {
  if (renderInfoResultText(r).length <= maxChars) return r;
  let summary = "";
  let summarySize = 0;
  const setSummary = (s: string) => {
    summary = s;
    summarySize = summaryPart(s).length;
  };
  const findings = new SectionSize<Finding>(FINDINGS_HEAD, (f, i) => findingLine(f, i).length);
  const sources = new SectionSize<Source>(SOURCES_HEAD, (s) => sourceLine(s).length);
  const gaps = new SectionSize<string>(GAPS_HEAD, (g) => gapLine(g).length);
  const len = () => summarySize + findings.size + sources.size + gaps.size;
  const done = (): InfoResult => ({
    ...r,
    summary,
    findings: findings.items,
    // 来源按编号排（排序是稳定的：编号相同的照放进来的顺序）
    sources: [...sources.items].sort((a, b) => a.n - b.n),
    gaps: gaps.items,
    truncated: true,
  });
  setSummary(clip(r.summary, Math.max(0, Math.floor(maxChars / 2))));
  // 结论本身放不下（maxChars 很小）：只留截短的结论。按现在的长度减去超出的字数（原来按全文长度减，减得不够）。
  if (len() > maxChars) {
    while (len() > maxChars && summary.length > 0) setSummary(clip(r.summary, Math.max(0, summary.length - (len() - maxChars))));
    return done();
  }
  const tryAdd = <T>(section: SectionSize<T>, item: T, shrink: (item: T, room: number) => T | null): T | null => {
    const others = len() - section.size;
    if (others + section.sizeWith(item) <= maxChars) {
      section.push(item);
      return item;
    }
    const room = maxChars - len();
    const small = room > 40 ? shrink(item, room - 30) : null;
    if (small === null || others + section.sizeWith(small) > maxChars) return null;
    section.push(small);
    return small;
  };
  // 每条发现连同它引用、还没放进去的来源一起放：放得下才留，免得留下的发现引用的来源被截掉。
  const byN = new Map(r.sources.map((s) => [s.n, s] as const));
  const placed = new Set<Source>();
  for (const f of r.findings) {
    const need = [...new Set(f.sourceRefs)].map((n) => byN.get(n)).filter((s): s is Source => !!s && !placed.has(s));
    for (const s of need) {
      sources.push(s);
      placed.add(s);
    }
    if (!tryAdd(findings, f, (x, room) => ({ ...x, claim: clip(x.claim, room) }))) {
      const drop = new Set(need);
      sources.removeWhere((s) => drop.has(s));
      for (const s of need) placed.delete(s);
      break;
    }
  }
  for (const s of r.sources) {
    if (placed.has(s)) continue;
    const added = tryAdd(sources, s, (x, room) => ({ ...x, title: clip(x.title, Math.max(10, room - x.ref.length)) }));
    if (!added) break;
    placed.add(added);
  }
  for (const g of r.gaps) {
    if (!tryAdd(gaps, g, (x, room) => clip(x, room))) break;
  }
  // 结论截掉了一半，后面还有空：把结论补回去。
  if (summary.length < r.summary.length) {
    const room = maxChars - len();
    if (room > 0) setSummary(clip(r.summary, summary.length + room));
    while (len() > maxChars && summary.length > 0) setSummary(clip(r.summary, summary.length - (len() - maxChars)));
  }
  return done();
}
