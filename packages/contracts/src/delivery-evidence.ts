// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkOrder } from "./entities.ts";
import { DeliverySummaryText, satisfied } from "./goals.ts";
import { sha256Hex } from "./sha256.ts";

type Criterion = NonNullable<WorkOrder["managed"]>["criteria"][number];
/** Same-revision owner controls bind the exact criterion and disclosure cursor. */
export function evidenceControlFingerprint(order: WorkOrder, criterionId: string): string | null {
  const m = order.managed, c = m?.criteria.find(c => c.id === criterionId);
  return m && c ? sha256Hex(JSON.stringify([order.id, m.revision, c, m.deliverySummaryVersion ?? 0,
    m.agentId, m.artifactAgentId, m.changedHead, m.blockedBy, m.accepted])) : null;
}
export function evidenceUnavailable(c: Criterion): boolean { return !!(c.evidenceClearedAt || c.evidenceExpiredAt); }
export function evidenceAvailability(c: Criterion): string {
  return c.evidenceClearedAt ? "证据引用已清除，当前无法复核" : c.evidenceExpiredAt ? "证据已标记过期，当前无法复核" :
    c.status === "pending" ? "尚未检查" : c.status === "failed" ? "核对未通过" :
    c.status === "na" ? "本人记录不适用" : c.reviewedAt && c.source && (c.evidence?.trim() || c.checkRunId) ? "已有本版核对记录" : "缺少可核对的来源";
}
const verdict = { passed: "通过", failed: "未通过", pending: "待核对", na: "不适用" };
function label(c: Criterion, i: number) {
  const text = c.title.trim().slice(0, 96);
  return DeliverySummaryText.safeParse(text).success ? text : "第 " + (i + 1) + " 项验收";
}
/** Source-only structured facts. Never copy reports, raw evidence, descriptions or conversation text. */
export function minimumDeliveryDraft(order: WorkOrder): string | undefined {
  const m = order.managed;
  if (!m || m.supersededBy || m.changedHead || m.blockedBy || m.criteria.some(evidenceUnavailable) ||
      m.inputs?.some(i => i.summaryClearedAt) || !m.criteria.some(c => c.reviewedAt && c.source) ||
      ["canceled", "rejected"].includes(order.status)) return;
  const count = (status: Criterion["status"]) => m.criteria.filter(c => c.status === status).length;
  const lines = ["本版验收：通过 " + count("passed") + " 项，未通过 " + count("failed") + " 项，待核对 " + count("pending") + " 项，不适用 " + count("na") + " 项。",
    ...m.criteria.map((c, i) => ({ c, i })).sort((a, b) => Number(["failed", "pending"].includes(b.c.status)) - Number(["failed", "pending"].includes(a.c.status)))
      .slice(0, 6).map(({ c, i }) => label(c, i) + "：" + verdict[c.status])];
  if (m.criteria.length > 6) lines.push("其余 " + (m.criteria.length - 6) + " 项请在来源逐项核对");
  lines.push(m.criteria.every(c => satisfied(c) && (c.status === "na" || c.source && c.reviewedAt && (c.evidence?.trim() || c.checkRunId))) && order.status === "completed" ? "已记录本版验收，交接不代表新的执行授权。" : "仅交付已核对部分，未通过和待核对项不作完成承诺。");
  lines.push("仅依据本版结构化验收状态起草，未包含原报告、证据正文或完整聊天；费用需另核对。");
  return DeliverySummaryText.safeParse(lines.join("\n")).data;
}
export type HistoryCost = { totalUsd: number; reservedUsd: number; unresolved: number; unmetered: number };
/** Local read-only answer. No execution, model request, new authority or previous-version bodies. */
export function historyResultAnswer(order: WorkOrder, question: string, cost?: HistoryCost): string {
  const m = order.managed;
  if (!m || !question.trim()) return "请选择当前可见的结果并输入问题。";
  const lines = ["第 " + m.revision + " 版历史结果核对 · " + (order.status === "completed" ? "曾记录验收完成" : order.status === "canceled" ? "已取消" : m.paused ? "已暂停" : "尚未完成")];
  if (/费用|花费|预算|账单|cost/iu.test(question)) lines.push(cost ?
    "已知费用 " + cost.totalUsd + " 美元；预留 " + cost.reservedUsd + " 美元；待对账 " + cost.unresolved + " 轮；未计量 " + cost.unmetered + " 轮。未知费用不能视为免费。" : "当前没有可核对的费用汇总，请展开原费用与对账记录；未知费用不能视为免费。");
  else lines.push(...m.criteria.map((c, i) => label(c, i) + " · 原记录" + verdict[c.status] + " · " + evidenceAvailability(c)));
  if (m.changedHead) lines.push("当前产物版本已变化，旧验收不能证明新版本。");
  if (m.blockedBy) lines.push("前置材料或授权失效，受影响项需修订并重新核对。");
  if (m.recovery && !m.recovery.confirmedAt) lines.push("原执行结果待核实；不能重发。");
  if (/来源|证据|检查|依据|清除|过期/u.test(question)) lines.push("可在原验收清单展开本版来源与检查引用；已清除或过期的材料不会重新读取。");
  lines.push("这里只回答当前已授权的结构化事实；未提供的原因与主观质量仍未知。此追问不会恢复、派发、付费调用模型或更改原结论。");
  return lines.join("\n");
}
