// SPDX-License-Identifier: GPL-3.0-or-later
import { coordinationAgentIds, coordinationEvidence, taskDuties, type WorkOrder } from "@opendots/contracts";
import type { Draft } from "./draft.ts";
import type { StateView } from "./state.ts";

export function coordinationProjection(view: StateView, seed: WorkOrder) {
  const m = seed.managed;
  if (!m || m.supersededBy) return null;
  const ids = m.members?.length ? m.members : [seed.id];
  if (ids.length > 16 || new Set(ids).size !== ids.length) return null;
  const orders = ids.map(id => view.get("workOrders", id));
  if (orders.some(order => !order?.managed || order.managed.goalId !== m.goalId)) return null;
  const group = orders as WorkOrder[];
  const evidence = group.map(order => {
    const agentId = order.managed!.agentId;
    const agent = agentId ? view.get("agents", agentId) : undefined;
    const turns = coordinationAgentIds(order).flatMap(agentId => view.find("agentTurns", { agentId })
      .filter(turn => turn.workOrderId === order.id).sort((a, b) => b.ordinal - a.ordinal || b.id.localeCompare(a.id)).slice(0, 2));
    const runs = turns.flatMap(turn => { const run = turn.checkRunId ? view.get("checkRuns", turn.checkRunId) : null; return run ? [run] : []; });
    return coordinationEvidence(order, turns, runs, agent?.workOrderId === order.id ? agent.queuedReason : undefined, agent ?? undefined);
  });
  const result = taskDuties(group, evidence);
  // A failed/paused item's original bill becoming known changes whether the owner
  // can assess a continuation. Duty prose may be identical across that transition.
  // Only this readiness bit joins the edge: seq, token/output and amount updates do not.
  const costReadiness = result.duties.filter(duty => ["diagnose", "reconcile", "resume"].includes(duty.kind)).map(duty => {
    const source = evidence.find(e => e.workOrderId === duty.workOrderId);
    const turns = [...new Map([source?.turn, ...(source?.related ?? []).map(r => r.turn)]
      .filter(turn => !!turn && turn.workOrderId === duty.workOrderId)
      .map(turn => [turn!.id, turn!] as const)).values()];
    const order = group.find(order => order.id === duty.workOrderId)!;
    const participants = coordinationAgentIds(order);
    const recorded = turns.length > 0 && participants.every(id => turns.some(turn => turn.agentId === id)) &&
      turns.every(turn => turn.spend?.complete && turn.spend.costUsd !== null &&
      turn.spend.source !== "unmetered" && turn.spend.source !== "unknown_auth" && !turn.spend.unpricedModels?.length);
    return { workOrderId: duty.workOrderId, revision: duty.revision, recorded };
  });
  return result.complete ? { root: group[0]!, result, costReadiness,
    key: JSON.stringify([result.duties, costReadiness]) } : null;
}

/** Same transaction as the source event. No delivery, model request or effect.
 * Equal writes and event replays have no before/after edge. One redacted owner notification
 * per goal is updated instead of accumulating competing actionable entries. */
export function reconcileTaskDuties(d: Draft): void {
  const seeds = new Map<string, WorkOrder>();
  // The purge rewrote both history and the base view before this command.
  // Only freshly invalidated evidence on the same live revision supplies an edge.
  const cleared = new Set<string>();
  for (const { workOrderId, revision } of d.ctx.clearedEvidence ?? []) {
    const order = d.get("workOrders", workOrderId), m = order?.managed;
    if (!order || !m || m.supersededBy || m.revision !== revision || order.status === "canceled") continue;
    if (!m.criteria.some(c => c.evidenceClearedAt || c.evidenceExpiredAt) && !m.inputs?.some(i => i.summaryClearedAt)) continue;
    seeds.set(m.goalId, order);
    cleared.add(m.goalId);
  }
  for (const event of d.output().events) {
    let orderId: string | null | undefined;
    if (event.type === "work_order.updated") orderId = event.payload.id;
    else if (event.type === "agent.updated") orderId = event.payload.workOrderId;
    else if (event.type === "agent_turn.updated") orderId = event.payload.workOrderId;
    else if (event.type === "check_run.updated" && event.payload.agentId) orderId = d.get("agents", event.payload.agentId)?.workOrderId;
    if (!orderId) continue;
    const order = d.get("workOrders", orderId);
    if (order?.managed && !order.managed.supersededBy) seeds.set(order.managed.goalId, order);
  }
  for (const seed of seeds.values()) {
    const after = coordinationProjection(d, seed);
    if (!after) continue;
    const beforeSeed = d.base.get("workOrders", seed.id);
    const before = beforeSeed ? coordinationProjection(d.base, beforeSeed) : null;
    if (before?.key === after.key && !cleared.has(seed.managed!.goalId)) continue;
    const id = "ntf:goal-follow-up:" + encodeURIComponent(seed.managed!.goalId);
    const existing = d.get("notifications", id);
    if (!after.result.duties.length) {
      if (existing?.status === "unread") d.put("notifications", { ...existing, status: "read", readAt: d.now });
      continue;
    }
    const costsChanged = before?.costReadiness.some(old => after.costReadiness.some(current =>
      current.workOrderId === old.workOrderId && current.revision === old.revision && current.recorded !== old.recorded));
    // workOrderId makes existing legacy/API-token visibility guards hide this record.
    // No title, excerpt, source IDs, paths or model content enters the notification.
    d.put("notifications", { id, kind: "goal_follow_up", status: "unread", dotId: null, agentId: null,
      workOrderId: after.root.id, title: costsChanged ? "原轮次费用核实条件有变化" : "受管目标的接续条件有变化",
      body: costsChanged ? "请在本机原任务核对原轮次账单与接续条件。计量更新不构成新增费用或执行授权，仍需本人决定。未启动模型、派发或分享材料。" :
        "请在本机打开对应任务的协调面板，核对本版卡点、下一步及等待条件。未启动模型、派发或分享材料。",
      createdAt: d.now, readAt: null });
  }
}
