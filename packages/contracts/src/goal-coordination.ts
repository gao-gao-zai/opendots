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
/** Text-only drafts carry no execution, recipient, resource or fee authority. */
export const GoalCoordinationRequest = GoalControl.omit({ action: true }).extend({
  origin: GoalConversation, generation: z.int().positive(), commandId: z.string().uuid(),
  prompt: z.string().trim().min(1).max(6000),
});
export type GoalCoordinationRequest = z.infer<typeof GoalCoordinationRequest>;
export const GoalCoordinationDraft = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("revise"), ...OrderReassign.pick({ workOrderId: true, revision: true }).shape,
    proposal: z.string().trim().min(1).max(1000), reason: z.string().trim().min(1).max(1000) }),
  z.strictObject({ kind: z.literal("extend"), additions: z.array(z.strictObject({
    title: OrderReassign.shape.item.shape.title, description: z.string().trim().min(1).max(12000),
    criteria: OrderReassign.shape.item.shape.criteria,
  })).min(1).max(16) }),
]);
export type GoalCoordinationDraft = z.infer<typeof GoalCoordinationDraft>;
export const GoalCoordinationAnswer = z.strictObject({
  result: z.string().max(30000), basis: z.string().regex(/^[a-f0-9]{64}$/), draft: GoalCoordinationDraft.optional(),
});
export type GoalCoordinationAnswer = z.infer<typeof GoalCoordinationAnswer>;
const revisionEdit = OrderReassign.shape.item.pick({ description: true, criteria: true, steps: true, criterionRules: true })
  .extend({ ...OrderReassign.pick({ workOrderId: true, revision: true }).shape,
    retireWorkflowId: z.string().trim().min(1).max(256).optional() });
export const GoalCoordinationAdoption = z.strictObject({
  commandId: z.string().uuid(), request: GoalCoordinationRequest,
  basis: GoalCoordinationAnswer.shape.basis, confirmed: z.literal(true),
  change: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("revise"), payload: revisionEdit }),
    z.strictObject({ kind: z.literal("extend"), index: z.int().nonnegative().max(15), payload: GoalExtend }),
  ]),
});
export type GoalCoordinationAdoption = z.infer<typeof GoalCoordinationAdoption>;
