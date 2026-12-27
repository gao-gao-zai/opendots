// SPDX-License-Identifier: GPL-3.0-or-later
import { approvedDeliverySummary, type CoordinationEvidence, type WorkOrder } from "@opendots/contracts";
import { managedBinding } from "@opendots/core";
import type { ReadStore } from "../types.ts";

export function currentCoordinationEvidence(store: ReadStore, order: WorkOrder): CoordinationEvidence {
  const agentId = order.managed?.agentId;
  const agent = agentId ? store.get("agents", agentId) : undefined;
  const turns = agentId ? store.find("agentTurns", { agentId }).filter(t => t.workOrderId === order.id)
    .sort((a, b) => b.ordinal - a.ordinal) : [];
  const turn = turns[0], run = turn?.checkRunId ? store.get("checkRuns", turn.checkRunId) ?? undefined : undefined;
  const failed = (t: typeof turn) => {
    if (!t) return false;
    const r = t.checkRunId ? store.get("checkRuns", t.checkRunId) : null;
    return t.status === "failed" || t.status === "interrupted" || !!t.checkpointError ||
      !!(r && r.turnId === t.id && r.agentId === t.agentId && r.kind === "check" &&
        order.managed?.scope.kind === "project" && r.workspaceId === order.managed.scope.workspaceId &&
        (["failed", "timed_out", "cancelled"].includes(r.status) || r.results.some(c => c.status !== "passed")));
  };
  return { workOrderId: order.id, turn, run, queueReason: agent?.workOrderId === order.id ? agent.queuedReason : undefined,
    previousFailed: turns.length > 1 && failed(turns[0]) && failed(turns[1]) };
}

/** Same local source session and explicitly selected chief audience on every read. */
export function currentDeliverySummary(store: ReadStore, order: WorkOrder, evidence = currentCoordinationEvidence(store, order)) {
  const m = order.managed;
  if (!m?.deliverySummary || !m.coordination) return;
  const owner = store.get("dots", order.dotId), chief = store.get("dots", m.coordination.coordinatorId);
  const binding = owner && managedBinding(store, owner, { workOrderId: order.id, revision: m.revision });
  if (!binding || !chief || chief.role !== "chief" || chief.archivedAt || chief.rotating || chief.compacting ||
      !owner || owner.rotating) return;
  return approvedDeliverySummary(order, { sourceSessionId: binding.sessionId, sourceGeneration: binding.generation,
    coordinatorId: chief.id, coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: chief.contextGeneration ?? 1 }, evidence);
}
