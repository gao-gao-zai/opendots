// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

const id = z.string().trim().min(1).max(256);
export const GoalConversation = z.strictObject({ dotId: id, sessionId: id.nullable() });
export const ChiefConsent = z.strictObject({
  chiefId: id, generation: z.int().positive(), confirmed: z.literal(true),
});
// Only a manually reviewed chief proposal from an already authorized remote
// entry. This records provenance; it never grants dispatch or configuration access.
const RemotePlanOrigin = z.strictObject({
  channel: z.enum(["console", "telegram", "qq"]), generation: z.int().positive(), confirmed: z.literal(true),
});
export const GoalOrigin = GoalConversation.extend({
  transfer: ChiefConsent.optional(),
  // 本人从资源页明确核对的协调者。仅用于绑定当前代次，不代替授权。
  resourceGeneration: z.int().positive().optional(),
  // 仅供资源入口本次核对，按交付项索引区分本人手选和自动推荐。
  manualItems: z.array(z.int().min(0).max(15)).min(1).max(16).optional(),
  remotePlan: RemotePlanOrigin.optional(),
});
export type GoalOrigin = z.infer<typeof GoalOrigin>;

// The audit trail contains references only. Never copy another order's private
// description, evidence, prompt or conversation into a sibling order.
export const GoalCoordination = z.strictObject({
  origin: GoalConversation,
  coordinatorId: id,
  remotePlan: RemotePlanOrigin.optional(),
  consents: z.array(z.strictObject({
    at: z.string(), chiefId: id, fromDotId: id, addedOrderId: id.optional(),
  })).max(16),
});
export type GoalCoordination = z.infer<typeof GoalCoordination>;
