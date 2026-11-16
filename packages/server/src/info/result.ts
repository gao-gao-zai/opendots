// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集结果的文字版和截断（m2-spec 4.5）。投给 Dot 的按 resultMaxChars 截断由决策函数做；运行器只在结果特别大时
// 按存储上限截（runner.ts 的 INFO_RESULT_STORE_MAX_CHARS），没截断的全文另存（files.ts）。
import type { InfoResult } from "@opendots/contracts";

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  return max <= 1 ? s.slice(0, Math.max(0, max)) : `${s.slice(0, max - 1)}…`;
}

/** 结果的文字版：结论、发现（注明来源编号）、来源、没查到的。 */
export function renderInfoResultText(r: InfoResult): string {
  const parts: string[] = [`结论：\n${r.summary.trim() || "（没有写结论）"}`];
  if (r.findings.length > 0) {
    const lines = r.findings.map((f, i) => {
      const refs = f.sourceRefs.length > 0 ? `（来源 ${f.sourceRefs.map((n) => `[${n}]`).join("")}）` : "（没有注明来源）";
      return `${i + 1}. ${f.claim.trim()}${refs}`;
    });
    parts.push(`发现：\n${lines.join("\n")}`);
  }
  if (r.sources.length > 0) {
    const kind = { url: "网页", file: "文件", mcp: "MCP" } as const;
    parts.push(`来源：\n${r.sources.map((s) => `[${s.n}] ${s.title.trim() || "（无标题）"} — ${s.ref}（${kind[s.kind]}）`).join("\n")}`);
  }
  if (r.gaps.length > 0) parts.push(`没查到的：\n${r.gaps.map((g) => `- ${g.trim()}`).join("\n")}`);
  return parts.join("\n\n");
}

/**
 * 截到文字版不超过 maxChars：结论优先（最多占一半），然后按顺序放发现、发现引用的来源、其余来源、没查到的，
 * 放不下的项截短或丢掉。截过的 truncated 记 true。
 */
export function fitInfoResult(r: InfoResult, maxChars: number): InfoResult {
  if (renderInfoResultText(r).length <= maxChars) return r;
  const out: InfoResult = { ...r, summary: "", findings: [], sources: [], gaps: [], truncated: true };
  const len = () => renderInfoResultText(out).length;
  out.summary = clip(r.summary, Math.max(0, Math.floor(maxChars / 2)));
  // 结论本身放不下（maxChars 很小）：只留截短的结论。
  if (len() > maxChars) {
    out.summary = clip(r.summary, Math.max(0, r.summary.length - (len() - maxChars)));
    return out;
  }
  const tryAdd = <T>(list: T[], item: T, shrink: (item: T, room: number) => T | null): boolean => {
    list.push(item);
    if (len() <= maxChars) return true;
    list.pop();
    const room = maxChars - len();
    const small = room > 40 ? shrink(item, room - 30) : null;
    if (small === null) return false;
    list.push(small);
    if (len() <= maxChars) return true;
    list.pop();
    return false;
  };
  // 每条发现连同它引用、还没放进去的来源一起放：放得下才留，免得留下的发现引用的来源被截掉。
  const byN = new Map(r.sources.map((s) => [s.n, s] as const));
  const sortSources = () => out.sources.sort((a, b) => a.n - b.n);
  for (const f of r.findings) {
    const need = [...new Set(f.sourceRefs)].map((n) => byN.get(n)).filter((s): s is InfoResult["sources"][number] => !!s && !out.sources.includes(s));
    out.sources.push(...need);
    sortSources();
    const ok = tryAdd(out.findings, f, (x, room) => ({ ...x, claim: clip(x.claim, room) }));
    if (!ok) {
      out.sources = out.sources.filter((s) => !need.includes(s));
      break;
    }
  }
  for (const s of r.sources) {
    if (out.sources.includes(s)) continue;
    if (!tryAdd(out.sources, s, (x, room) => ({ ...x, title: clip(x.title, Math.max(10, room - x.ref.length)) }))) break;
    sortSources();
  }
  for (const g of r.gaps) {
    if (!tryAdd(out.gaps, g, (x, room) => clip(x, room))) break;
  }
  // 结论截掉了一半，后面还有空：把结论补回去。
  if (out.summary.length < r.summary.length) {
    const room = maxChars - len();
    if (room > 0) out.summary = clip(r.summary, out.summary.length + room);
    while (len() > maxChars && out.summary.length > 0) out.summary = clip(r.summary, out.summary.length - (len() - maxChars));
  }
  return out;
}
