// SPDX-License-Identifier: GPL-3.0-or-later
import { approvedDeliverySummary, coordinationAgentIds, coordinationEvidence, type CoordinationEvidence, type WorkOrder } from "@opendots/contracts";
import { managedBinding } from "@opendots/core";
import type { ReadStore } from "../types.ts";

export function currentCoordinationEvidence(store: ReadStore, order: WorkOrder): CoordinationEvidence {
  const agentId = order.managed?.agentId;
  const agent = agentId ? store.get("agents", agentId) : undefined;
  const turns = coordinationAgentIds(order).flatMap(agentId => store.find("agentTurns", { agentId })
    .filter(t => t.workOrderId === order.id).sort((a, b) => b.ordinal - a.ordinal || b.id.localeCompare(a.id)).slice(0, 2));
  const runs = turns.flatMap(t => { const run = t.checkRunId ? store.get("checkRuns", t.checkRunId) : null; return run ? [run] : []; });
  return coordinationEvidence(order, turns, runs, agent?.workOrderId === order.id ? agent.queuedReason : undefined, agent ?? undefined);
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
