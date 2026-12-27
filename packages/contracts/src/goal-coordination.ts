// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { GoalControl, OrderReassign } from "./goals.ts";
import { ChiefConsent, GoalConversation, GoalOrigin } from "./goal-origin.ts";
export * from "./goal-origin.ts";

export const GoalExtend = GoalControl.omit({ action: true }).extend({
  conversation: GoalConversation,
  consent: ChiefConsent,
  ownerGeneration: z.int().positive(),
  // Server-validated saved remote pending work; this never grants execution.
  remotePlan: GoalOrigin.shape.remotePlan,
  item: OrderReassign.shape.item,
  // Only existing entries in the exact version vector may be dependencies.
  dependsOn: z.array(z.string().trim().min(1).max(256)).max(15),
});
export type GoalExtend = z.infer<typeof GoalExtend>;

// Use the same transitive set for the confirmation and the transaction.
export function dependentOrderIds(orders: readonly import("./entities.ts").WorkOrder[], id: string) {
  const ids = new Set([id]);
  for (const parent of ids) {
    for (const order of orders) {
      if (!order.managed?.supersededBy && order.managed?.dependsOn.includes(parent)) ids.add(order.id);
    }
  }
  return ids;
}
