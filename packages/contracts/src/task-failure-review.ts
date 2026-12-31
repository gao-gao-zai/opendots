// SPDX-License-Identifier: GPL-3.0-or-later
import type { AgentTurn, WorkOrder } from "./entities.ts";
import { WORK_ORDER_TERMINAL } from "./enums.ts";
import { sha256Hex } from "./sha256.ts";
import { coordinationAgentIds, investigationContinuation, taskDiagnosis, taskInvestigation, type CoordinationEvidence } from "./task-coordination.ts";

export const FAILURE_DRAFT_TTL_MS = 24 * 60 * 60_000;

/** Local platform facts only. This object is neither an execution nor a disclosure grant. */
export function taskFailureReview(order: WorkOrder, evidence?: CoordinationEvidence) {
  const worksheet = taskInvestigation(order, evidence), m = order.managed;
  if (!worksheet || !m || WORK_ORDER_TERMINAL.includes(order.status)) return null;
  const diagnosis = taskDiagnosis(order, evidence);
  const participants = new Set(coordinationAgentIds(order));
  const missingExpectedTurn = !!m.agentId && (!evidence || evidence.workOrderId !== order.id ||
    evidence.turn?.agentId !== m.agentId || evidence.turn.workOrderId !== order.id);
  const turns = evidence?.workOrderId === order.id
    ? [...new Map([evidence.turn, ...(evidence.related ?? []).map(e => e.turn)]
      .filter((t): t is AgentTurn => !!t && t.workOrderId === order.id && participants.has(t.agentId))
      .map(t => [t.id, t] as const)).values()] : [];
  const costRows = turns.map(t => ({ turnId: t.id, knownUsd: t.spend?.costUsd ?? null,
    complete: !!t.spend?.complete && t.spend.costUsd !== null && t.spend.source !== "unmetered" }));
  const costsUnknown = missingExpectedTurn || costRows.some(row => !row.complete);
  const repeated = diagnosis.signals.includes("repeated") || !!m.repairUsed && diagnosis.signals.includes("failed");
  const blocked = missingExpectedTurn || diagnosis.signals.some(s => ["unknown", "stale", "conflict"].includes(s)) ||
    !!m.recovery && !m.recovery.confirmedAt || order.plan.some(s => s.status === "in_progress") ||
    !!m.workflowTurnsUsed || order.executionPolicy.strategy === "workflow";
  const references = [diagnosis.execution?.turnId && "原轮次 " + diagnosis.execution.turnId,
    diagnosis.execution?.checkRunId && "平台检查 " + diagnosis.execution.checkRunId,
    ...diagnosis.criteria.filter(c => c.status === "failed").map(c => "原验收项 " + c.number)]
    .filter((s): s is string => !!s);
  const fact = diagnosis.facts.length ? diagnosis.facts.join("；") : diagnosis.summary;
  const action = diagnosis.cause === "environment" ? "核对原执行环境的未满足条件，恢复后另行申请原范围检查" :
    diagnosis.cause === "check" ? "核对同版本失败检查，保留原检查和全部验收，预览最小修正与复验" :
    diagnosis.cause === "execution" ? "核实原进程、产物与费用收尾，再申请最小接续" :
    "对照失败验收与原产物，保留原限制，预览最小修订与受影响项复验";
  const unknowns = [...diagnosis.uncertainties,
    ...(costsUnknown ? ["原轮次费用尚未完整核实，未知金额不能视作零"] : []),
    "根因未由平台记录证明；新增执行费用和实际单轮金额尚未批准，预算预留不保证费用上限"];
  const fields = { fact, evidence: references.join("；") || "本版原验收记录", action, unknowns: [...new Set(unknowns)].join("；") };
  const stopReasons = [...(repeated ? ["一次返工已用或连续失败；没有可区分原因的新事实时停止追加尝试"] : []),
    ...(blocked ? ["原结果、来源、在途步骤或专用分工须先在原入口核实"] : []),
    ...(costsUnknown ? ["原费用待对账，先核对原轮次账单"] : [])];
  return { kind: "opendots.failure-review.v1" as const, workOrderId: order.id, revision: m.revision,
    sourceFingerprint: worksheet.sourceFingerprint,
    viewFingerprint: sha256Hex(JSON.stringify([worksheet.sourceFingerprint, m.repair, m.repairUsed, costRows])),
    diagnosis, fields, costRows, costsUnknown, repeated, blocked, stopReasons,
    additionalCost: "整理本卡和保存修订不调用模型。调查、修复或重验会新增执行轮次；金额未知，须按原入口另行核对账户、预留和授权。",
    repair: m.repair, repairUsed: !!m.repairUsed };
}

export type FailureReview = NonNullable<ReturnType<typeof taskFailureReview>>;
export type FailureDraft = {
  workOrderId: string; revision: number; viewFingerprint: string; expiresAt: number;
  fact: string; evidence: string; action: string; unknowns: string;
};
export function createFailureDraft(review: FailureReview, now: number): FailureDraft {
  return { workOrderId: review.workOrderId, revision: review.revision, viewFingerprint: review.viewFingerprint,
    expiresAt: now + FAILURE_DRAFT_TTL_MS, ...review.fields };
}
export function failureDraftCurrent(draft: FailureDraft, review: FailureReview, now: number) {
  return Number.isFinite(now) && now < draft.expiresAt && draft.workOrderId === review.workOrderId &&
    draft.revision === review.revision && draft.viewFingerprint === review.viewFingerprint;
}

const uninformative = /^(?:无|没有|暂无|未知|不详|同上|待填写|待补充|待核实|不变|未变化|无变化|无新增(?:事实|证据)?|没有新(?:事实|证据)|n\/?a|none|unknown)[。.!！\s]*$/iu;
export function informativeInvestigationText(text: string) {
  return text.trim().length >= 4 && !uninformative.test(text.trim()) && !/^\[[^\]]*待[^\]]*\]$/u.test(text.trim());
}

/** A repeat may retain a real owner-attested revision, but cannot be unlocked by the automatic seed or old text. */
export function failureFactsProblem(order: WorkOrder, review: FailureReview, fact: string, reference: string) {
  if (!informativeInvestigationText(fact) || !informativeInvestigationText(reference))
    return "请补充可区分原因的事实与可回看的依据；空白、未知或无新增证据不能解除等待";
  if (review.repeated) {
    const old = [order.description, ...(order.managed?.history ?? []).map(h => h.description)];
    if (fact.trim() === review.fields.fact || reference.trim() === review.fields.evidence ||
        old.some(text => text.includes(fact.trim())) || old.some(text => text.includes(reference.trim())))
      return "连续失败后须补充新的区分性事实与依据；重用平台失败摘要或旧材料不能追加尝试";
  }
  return null;
}

export function failureRevisionDraft(order: WorkOrder, evidence: CoordinationEvidence | undefined,
  draft: FailureDraft, confirmed: boolean, constraintsReviewed: boolean, costsReviewed: boolean, now: number) {
  const review = taskFailureReview(order, evidence);
  if (!review || !failureDraftCurrent(draft, review, now) || review.blocked || review.costsUnknown ||
      failureFactsProblem(order, review, draft.fact, draft.evidence)) return null;
  return investigationContinuation(order, evidence, { sourceFingerprint: review.sourceFingerprint,
    fact: draft.fact, evidence: draft.evidence, action: draft.action, unknowns: draft.unknowns,
    confirmed, constraintsReviewed, costsReviewed });
}

/** Guard the legacy HTTP payload as well as the new UI. Plain owner revisions use their existing path. */
export function investigationRevisionProblem(order: WorkOrder, evidence: CoordinationEvidence | undefined, payload: {
  expectedInvestigationFingerprint?: string; description: string; criteria: string[];
  criterionRules?: unknown[]; steps?: unknown[];
}) {
  if (!payload.expectedInvestigationFingerprint) return null;
  const review = taskFailureReview(order, evidence), m = order.managed;
  if (!review || !m || payload.expectedInvestigationFingerprint !== review.sourceFingerprint)
    return "调查来源已变化，请重新核对";
  if (review.blocked || review.costsUnknown) return review.stopReasons.join("；");
  const prefix = order.description + "\n\n本人核对后的最小接续草案（未批准执行或新增费用）\n新事实：";
  if (!payload.description.startsWith(prefix)) return "调查修订必须保留原要求并附本人核对的新事实与依据";
  const rest = payload.description.slice(prefix.length), evidenceAt = rest.indexOf("\n依据编号及核对结果："),
    actionAt = rest.indexOf("\n拟申请的最小动作："), unknownAt = rest.indexOf("\n仍未知项：");
  if (evidenceAt < 0 || actionAt <= evidenceAt || unknownAt <= actionAt) return "调查新事实、依据和最小动作不完整";
  const fact = rest.slice(0, evidenceAt), reference = rest.slice(evidenceAt + "\n依据编号及核对结果：".length, actionAt),
    action = rest.slice(actionAt + "\n拟申请的最小动作：".length, unknownAt);
  const factsProblem = failureFactsProblem(order, review, fact, reference);
  if (factsProblem) return factsProblem;
  if (!informativeInvestigationText(action)) return "调查修订缺少可核对的最小动作";
  const tail = "\n保留全部原要求、禁止事项、验收规则与原步骤。原连续失败、来源、派发及计费门槛不由本草案解除。\n" +
    "本人已核对原禁止事项、旧版差异和费用；后续恢复、执行和费用仍须在原入口另行确认。";
  const unknowns = rest.slice(unknownAt + "\n仍未知项：".length);
  if (!unknowns.endsWith(tail) || !unknowns.slice(0, -tail.length).trim()) return "须保留未知项和原权限、计费边界";
  const steps = order.plan.map(s => ({ title: s.title, kind: s.managed?.kind ?? "execute",
    dependsOn: s.dependsOn.map(id => order.plan.findIndex(p => p.id === id)) }));
  if (JSON.stringify(payload.criteria) !== JSON.stringify(m.criteria.map(c => c.title)) ||
      JSON.stringify(payload.criterionRules ?? []) !== JSON.stringify(m.criteria.map(c => c.rule ?? {})) ||
      JSON.stringify(payload.steps ?? []) !== JSON.stringify(steps))
    return "调查接续须保留全部原验收、规则和步骤；改变要求请走本人普通修订入口";
  return null;
}
