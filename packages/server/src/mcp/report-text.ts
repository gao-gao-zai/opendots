// SPDX-License-Identifier: GPL-3.0-or-later
// 汇报的长度上限（m1-spec 4.7、D-41）：超过约 8000 字时全文另存成文件，命令里的汇报按比例截短。
import type { Report } from "@opendots/contracts";

export const REPORT_TEXT_LIMIT = 8000;

const FIELDS = ["summary", "changes", "openIssues", "decisionsNeeded"] as const;
type Field = (typeof FIELDS)[number];

const TRUNCATED_MARK = "…（已截断，全文已保存）";

/** 汇报正文的长度（四个文字字段加起来）。 */
export function reportTextLength(r: Report): number {
  return FIELDS.reduce((n, f) => n + r[f].length, 0);
}

/** 存成文件的全文。 */
export function renderReportText(r: Report, meta: { agentId: string; generation: number; submittedAt: string }): string {
  return [
    `# 汇报`,
    ``,
    `- Agent：${meta.agentId}（第 ${meta.generation} 代进程）`,
    `- 提交时间：${meta.submittedAt}`,
    `- 状态：${r.status}`,
    ``,
    `## 做了什么`,
    ``,
    r.summary,
    ``,
    `## 改动在哪里`,
    ``,
    r.changes,
    ``,
    `## 遗留问题`,
    ``,
    r.openIssues,
    ``,
    // 中性写法（m2-spec 6.3）：读汇报的可能是 Dot，也可能是你
    `## 需要别人决定的事`,
    ``,
    r.decisionsNeeded,
    ``,
  ].join("\n");
}

/**
 * 截到总长不超过 limit：短的字段保持完整，长的字段平分剩下的额度（不会让排在后面的字段整个被挤掉）。
 * 被截短的字段末尾注明"已截断"。
 */
export function truncateReport(r: Report, limit = REPORT_TEXT_LIMIT): Report {
  if (reportTextLength(r) <= limit) return r;
  const budget = new Map<Field, number>();
  let remaining = limit;
  let open = [...FIELDS].sort((a, b) => r[a].length - r[b].length);
  while (open.length) {
    const share = Math.floor(remaining / open.length);
    const first = open[0]!;
    if (r[first].length <= share) {
      budget.set(first, r[first].length);
      remaining -= r[first].length;
      open = open.slice(1);
      continue;
    }
    for (const f of open) budget.set(f, share);
    break;
  }
  const out = { ...r };
  for (const f of FIELDS) {
    const max = budget.get(f) ?? r[f].length;
    if (r[f].length > max) out[f] = r[f].slice(0, Math.max(0, max - TRUNCATED_MARK.length)) + TRUNCATED_MARK;
  }
  return out;
}
