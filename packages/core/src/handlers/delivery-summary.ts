// SPDX-License-Identifier: GPL-3.0-or-later
import { coordinationAgentIds, coordinationEvidence, deliverySummaryFingerprint, taskSourceFingerprint, type Command, type CommandOf, type CoordinationEvidence, type WorkOrder } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { managedBinding } from "../managed-context.ts";
import { must, reject } from "./helpers.ts";

type SummaryControl = Extract<CommandOf<"work_order.control">["payload"], { action: "approve_summary" | "revoke_summary" }>;
export function summarySourceEvidence(d: Pick<Draft, "find" | "get">, order: WorkOrder): CoordinationEvidence {
  const agentId = order.managed?.agentId;
  const agent = agentId ? d.get("agents", agentId) : undefined;
  const turns = coordinationAgentIds(order).flatMap(agentId => d.find("agentTurns", { agentId })
    .filter(t => t.workOrderId === order.id).sort((a, b) => b.ordinal - a.ordinal || b.id.localeCompare(a.id)).slice(0, 2));
  const runs = turns.flatMap(t => { const run = t.checkRunId ? d.get("checkRuns", t.checkRunId) : null; return run ? [run] : []; });
  return coordinationEvidence(order, turns, runs, agent?.workOrderId === order.id ? agent.queuedReason : undefined, agent ?? undefined);
}
/** Owner-only local preview. This creates neither a delivery nor an execution permission. */
export function controlDeliverySummary(d: Draft, cmd: Command, p: SummaryControl) {
  if (cmd.actor !== "user" || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId))
    reject("forbidden", "交付摘要只能由本人在本机预览并单独确认");
  const order = must(d, "workOrders", p.workOrderId, "任务单"), m = order.managed;
  if (!m || m.supersededBy || m.revision !== p.revision || (m.deliverySummaryVersion ?? 0) !== p.expectedVersion)
    reject("conflict", "摘要、来源版本或撤销状态已变化，请重新预览");
  const version = (m.deliverySummaryVersion ?? 0) + 1;
  if (p.action === "revoke_summary") {
    if (!m.deliverySummary) reject("conflict", "摘要已撤销");
    d.update("workOrders", order.id, { managed: { ...m, deliverySummaryVersion: version, deliverySummary: undefined }, updatedAt: d.now });
    d.result = { workOrderId: order.id, summaryVersion: version, revoked: true };
    return;
  }
  const owner = must(d, "dots", order.dotId, "负责人"), chief = must(d, "dots", p.coordinatorId, "协调者");
  const binding = managedBinding(d, owner, { workOrderId: order.id, revision: m.revision });
  if (!binding || binding.sessionId !== p.sourceSessionId || binding.generation !== p.sourceGeneration ||
      owner.archivedAt || owner.rotating || chief.role !== "chief" || chief.archivedAt || chief.rotating || chief.compacting ||
      m.coordination?.coordinatorId !== chief.id || chief.currentSessionId !== p.coordinatorSessionId ||
      (chief.contextGeneration ?? 1) !== p.coordinatorGeneration)
    reject("forbidden", "摘要来源或指定总 Dot 的授权已变化，请重新预览");
  if (m.accepted && (m.accepted.revision !== m.revision || m.accepted.generation !== binding.generation || m.accepted.scopeId !== binding.scopeId))
    reject("forbidden", "原交付的验收授权已变化，请核对来源后重新建立有效验收");
  if (!p.confirmed || p.sourceFingerprint !== deliverySummaryFingerprint(order, summarySourceEvidence(d, order)))
    reject("conflict", "摘要依据已变化或已清除，请核对当前成果");
  d.update("workOrders", order.id, { managed: { ...m, deliverySummaryVersion: version, deliverySummary: {
    version, summary: p.summary, sourceFingerprint: p.sourceFingerprint, approvedAt: d.now,
    sourceSessionId: binding.sessionId, sourceGeneration: binding.generation, coordinatorId: chief.id,
    coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: chief.contextGeneration ?? 1,
  } }, updatedAt: d.now });
  d.result = { workOrderId: order.id, summaryVersion: version, approved: true };
}

/** Remove the live copy on either party's permission change; regrant cannot revive it. */
export function revokeSummaryAccess(d: Draft, dotId: string) {
  const candidates = new Map(d.find("workOrders", { dotId }).map(order => [order.id, order]));
  for (const order of d.find("workOrders", { "managed.deliverySummary.coordinatorId": dotId })) candidates.set(order.id, order);
  for (const order of candidates.values()) {
    const m = order.managed;
    if (!m?.deliverySummary) continue;
    d.update("workOrders", order.id, { managed: { ...m, deliverySummaryVersion: (m.deliverySummaryVersion ?? 0) + 1,
      deliverySummary: undefined }, updatedAt: d.now });
  }
}

/** Reply insertion and summary/revocation checks share the command transaction. */
export function summaryReplyCurrent(d: Draft, order: WorkOrder, version?: number, source?: string, taskSource?: string): boolean {
  if (taskSource && taskSource !== taskSourceFingerprint(order, summarySourceEvidence(d, order))) return false;
  const m = order.managed;
  if (version === undefined) return true; // Older runtime never included this new summary.
  if (!m || (m.deliverySummaryVersion ?? 0) !== version) return false;
  if (!source) return true;
  const s = m.deliverySummary, chief = s && d.get("dots", s.coordinatorId), owner = d.get("dots", order.dotId);
  const binding = owner && managedBinding(d, owner, { workOrderId: order.id, revision: m.revision });
  return !!(s && m.coordination?.coordinatorId === s.coordinatorId && !s.clearedAt && s.version === version && s.sourceFingerprint === source &&
    source === deliverySummaryFingerprint(order, summarySourceEvidence(d, order)) && binding && binding.sessionId === s.sourceSessionId &&
    binding.generation === s.sourceGeneration && chief && chief.role === "chief" && !chief.archivedAt && !chief.rotating &&
    !chief.compacting && chief.currentSessionId === s.coordinatorSessionId && (chief.contextGeneration ?? 1) === s.coordinatorGeneration);
}


/** Compare the exact model input again inside the revision transaction. */
export function stepSourceFingerprint(d: Draft, order: WorkOrder) {
  const s = order.managed?.deliverySummary;
  const disclosed = s && summaryReplyCurrent(d, order, s.version, s.sourceFingerprint) ? s.summary : undefined;
  return taskSourceFingerprint(order, summarySourceEvidence(d, order), disclosed);
}
