// SPDX-License-Identifier: GPL-3.0-or-later
import type { AgentTurn, WorkOrder } from "./entities.ts";
import { evidenceUnavailable } from "./delivery-evidence.ts";
import { coordinationAgentIds, deliverySummaryFingerprint, taskCoordination, type CoordinationEvidence } from "./task-coordination.ts";
import { taskFailureReview } from "./task-failure-review.ts";

/** Pure owner-visible projection. The caller must validate live summary audience/source grants.
 * Stored summaries, report bodies, evidence bodies and old requirements are never read here. */
export function goalDelivery(orders: readonly WorkOrder[], evidence: readonly CoordinationEvidence[] = [],
  approvedSummaries: ReadonlyMap<string, string> = new Map()) {
  const report = taskCoordination(orders, evidence);
  if (!report) return null;
  const items = report.rows.map(row => {
    const order = orders.find(o => o.id === row.id)!, m = order.managed!;
    const e = evidence.find(e => e.workOrderId === order.id);
    const participants = new Set(coordinationAgentIds(order));
    const turns = e?.workOrderId === order.id ? [...new Map([e.turn, ...(e.related ?? []).map(r => r.turn)]
      .filter((t): t is AgentTurn => !!t && t.workOrderId === order.id && participants.has(t.agentId))
      .map(t => [t.id, t] as const)).values()] : [];
    const metered = turns.filter(t => t.spend?.costUsd !== null && t.spend?.costUsd !== undefined);
    const knownUsd = metered.length ? metered.reduce((n, t) => n + t.spend!.costUsd!, 0) : null;
    const incomplete = turns.filter(t => !t.spend?.complete || t.spend.costUsd === null ||
      t.spend.source === "unmetered" || t.spend.source === "unknown_auth" || !!t.spend.unpricedModels?.length).length;
    const missing = [...participants].filter(id => !turns.some(t => t.agentId === id)).length;
    const cost = { knownUsd, pending: incomplete + missing, scope: "visible_turns" as const,
      state: !turns.length || incomplete || missing ? "unknown" as const : "recorded" as const,
      note: "仅当前可见执行轮次；历史轮次、总 Dot 对话和其他账单需在原费用区核对，未读到不代表免费。" };
    const sourceLost = !!m.changedHead || !!m.blockedBy || !!m.inputs?.some(i => i.summaryClearedAt);
    const usable = (c: typeof m.criteria[number]) => !sourceLost &&
      !row.diagnosis.signals.some(s => ["stale", "unknown", "conflict"].includes(s)) && !evidenceUnavailable(c) &&
      !!c.source && !!c.reviewedAt && !!(c.evidence?.trim() || c.checkRunId);
    const failure = taskFailureReview(order, e);
    const times = [...m.criteria.filter(usable).map(c => c.reviewedAt), ...turns.map(t => t.completedAt),
      row.diagnosis.execution?.checkCompletedAt].filter((date): date is string => !!date && Number.isFinite(Date.parse(date)));
    const summary = deliverySummaryFingerprint(order, e) ? approvedSummaries.get(row.id) : undefined;
    return { id: row.id, title: row.title, revision: row.revision, state: row.state,
      result: summary, disclosure: summary ? "owner_approved" as const : "status_only" as const,
      checksPassed: m.criteria.filter(c => c.status === "passed" && c.source === "check" && usable(c)).map(c => c.title),
      ownerAccepted: m.criteria.filter(c => c.status === "passed" && c.source === "owner" && usable(c)).map(c => c.title),
      humanDecision: m.criteria.filter(c => c.status === "pending" && !c.rule?.checkName).map(c => c.title),
      unchecked: row.unchecked, failed: row.failed, unavailable: m.criteria.filter(evidenceUnavailable).map(c => c.title),
      unknowns: [...new Set([...row.reasons, ...row.diagnosis.uncertainties,
        ...(sourceLost ? ["来源或交接材料失效，原结论仅供查阅"] : []),
        ...(cost.state === "unknown" ? ["费用尚未完整核实"] : [])])],
      cost, lastVerifiedAt: times.sort((a, b) => Date.parse(b) - Date.parse(a))[0], next: row.next,
      analysisOnly: !!failure && (!!failure.repeated || m.paused) && row.state !== "delivered",
      analysis: failure ? ["本版分析交付（修复未完成，未批准追加执行）", "已知事实：" + failure.fields.fact,
        "可核对依据：" + failure.fields.evidence, "仍未知：" + failure.fields.unknowns,
        "建议下一步：" + failure.fields.action, ...failure.stopReasons, failure.additionalCost,
        "本人可仅保留分析并在原项接管；其他独立成果按原授权继续。"].join("\n") : undefined,
    };
  });
  const pendingCosts = items.filter(i => i.cost.state === "unknown").length;
  return { complete: report.complete, status: report.status, delivered: report.delivered, total: report.total, items,
    pendingCosts, financialStatus: pendingCosts ? pendingCosts + " 项费用待核对；成果验收不代表账单已结清" :
      "可见轮次计量已记录，全部费用仍以原账单为准" };
}
