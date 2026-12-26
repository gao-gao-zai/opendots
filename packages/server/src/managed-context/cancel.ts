// SPDX-License-Identifier: GPL-3.0-or-later
import { dependentOrderIds, goalReport, type CommandOf, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

// Remote confirmations display one task. Fail closed if validating the version
// vector would require an invisible member or stopping any other task.
export function remoteCancellation(store: Pick<ReadStore, "get">, target: WorkOrder, visible: (o: WorkOrder) => boolean):
  CommandOf<"work_order.control"> | null {
  const m = target.managed;
  if (!m?.members?.includes(target.id) || m.supersededBy) return null;
  const group: WorkOrder[] = [];
  for (const id of m.members) {
    const order = store.get("workOrders", id);
    if (!order?.managed || order.managed.goalId !== m.goalId || order.managed.supersededBy ||
        (id === target.id && order.managed.revision !== m.revision) || !visible(order)) return null;
    group.push(order);
  }
  if (!goalReport(group) || dependentOrderIds(group, target.id).size !== 1) return null;
  return { type: "work_order.control", payload: {
    action: "cancel", workOrderId: target.id, revision: m.revision,
    revisions: group.map(o => ({ workOrderId: o.id, revision: o.managed!.revision })),
  } };
}
