// SPDX-License-Identifier: GPL-3.0-or-later
import { AGENT_HOLDS_SLOT, type AgentTurn, type WorkOrder, type WorkOrderDetail } from "@opendots/contracts";
import { reachedUsd, workOrderCost } from "./cost.ts";
import type { StateView } from "./state.ts";

export function unresolvedCost(t: AgentTurn) {
  if (t.status === "running") return false;
  const s = t.spend;
  return !s || s.source === "unknown_auth" || (s.source !== "unmetered" &&
    (!s.complete || s.costUsd === null || !!s.unpricedModels?.length));
}

// Each dispatch owns one reservation on its Agent. Query all historical orders,
// including replaced ones. Actual cumulative spend consumes (never adds to)
// that reservation. Both rows are already persisted in the event transaction.
export function goalCost(view: StateView, order: WorkOrder): NonNullable<WorkOrderDetail["goalCost"]> {
  const result: NonNullable<WorkOrderDetail["goalCost"]> = {
    totalUsd: 0, reservedUsd: 0, unresolved: 0, unmetered: 0, pending: [],
  };
  if (!order.managed) return result;
  for (const wo of view.find("workOrders", { "managed.goalId": order.managed.goalId })) {
    result.totalUsd += workOrderCost(view, wo.id);
    const byAgent = new Map<string, { spent: number; pending: boolean }>();
    for (const turn of view.find("agentTurns", { workOrderId: wo.id })) {
      const row = byAgent.get(turn.agentId) ?? { spent: 0, pending: false };
      const knownUsd = turn.spend?.costUsd ?? 0;
      row.spent += knownUsd;
      if (turn.spend?.source === "unmetered") result.unmetered++;
      if (unresolvedCost(turn)) {
        result.unresolved++;
        row.pending = true;
        if (wo.id === order.id) result.pending.push({
          turnId: turn.id, expectedSeq: turn.spend?.seq ?? null, startedAt: turn.startedAt, knownUsd,
        });
      }
      byAgent.set(turn.agentId, row);
    }
    for (const a of view.find("agents", { workOrderId: wo.id })) {
      const row = byAgent.get(a.id);
      if (a.managedReserveUsd && (row?.pending ||
          wo.managed?.agentId === a.id && !!wo.managed.recovery && !wo.managed.recovery.confirmedAt ||
          a.status === "queued" || a.status === "limited" || AGENT_HOLDS_SLOT.includes(a.status))) {
        result.reservedUsd += Math.max(0, a.managedReserveUsd - (row?.spent ?? 0));
      }
    }
  }
  return result;
}

export function goalBudgetProblem(view: StateView, order: WorkOrder, reserveUsd?: number, alreadyReserved = false): string | null {
  const m = order.managed;
  if (!m) return null;
  if (m.strictBudget) return "当前执行器不能强制限制单次费用，严格预算下不允许派发";
  const limit = m.goalBudgetUsd;
  if (limit === undefined && order.budget.costUsd === null) return null;
  if (limit !== undefined && !reserveUsd) return "请填写本次派发的预留金额";
  const ledger = goalCost(view, order);
  if (ledger.unresolved) return "同一目标下还有费用待核对，请先在原任务单对账";
  const exceeds = (amount: number, cap: number) => amount > cap && !reachedUsd(cap, amount);
  const own = workOrderCost(view, order.id);
  if (order.budget.costUsd !== null && (reachedUsd(own, order.budget.costUsd) ||
      exceeds(own + (reserveUsd ?? 0), order.budget.costUsd))) return "本单剩余预算不足";
  // Rounding tolerance can reconcile a sum with the limit, but cannot
  // authorize new work when no capacity remains. A queued Agent revalidating
  // its own existing reservation must still be able to consume it.
  if (limit !== undefined && (reachedUsd(ledger.totalUsd, limit) ||
      (!alreadyReserved && reachedUsd(ledger.totalUsd + ledger.reservedUsd, limit)) ||
      exceeds(ledger.totalUsd + ledger.reservedUsd + (alreadyReserved ? 0 : reserveUsd ?? 0), limit)))
    return "同一目标的剩余预算不足，请核对已花费用和其他任务的预留";
  return null;
}
