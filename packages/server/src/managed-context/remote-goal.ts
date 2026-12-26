// SPDX-License-Identifier: GPL-3.0-or-later
import { goalReport, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

// A partial membership list is never a preview of a whole-goal operation.
export function remoteGoalMembers(store: Pick<ReadStore, "get" | "find">, w: WorkOrder,
    visible: (order: WorkOrder) => boolean): WorkOrder[] | null {
  const m = w.managed, ids = m?.members;
  if (!m || m.supersededBy || !ids?.includes(w.id) || new Set(ids).size !== ids.length) return null;
  const key = [...ids].sort().join("\n");
  const current = store.find("workOrders", { "managed.goalId": m.goalId }).filter(o => !o.managed?.supersededBy);
  if (current.length !== ids.length || current.some(o => !ids.includes(o.id))) return null;
  const orders: WorkOrder[] = [];
  for (const id of ids) {
    const order = store.get("workOrders", id), managed = order?.managed;
    if (!order || !managed || managed.goalId !== m.goalId || managed.supersededBy ||
        !managed.members || [...managed.members].sort().join("\n") !== key || !visible(order)) return null;
    orders.push(order);
  }
  return goalReport(orders) ? orders : null;
}
