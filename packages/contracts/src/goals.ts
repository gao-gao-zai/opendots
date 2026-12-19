// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

const id = z.string().trim().min(1).max(256);
const title = z.string().trim().min(1).max(160);
const description = z.string().trim().min(1).max(12000);
const criteria = z.array(z.string().trim().min(1).max(1000)).min(1).max(20);
const revision = z.number().int().positive();
const address = { workOrderId: id, revision };
export const GoalScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("project"), projectId: id, workspaceId: id.optional() }),
  z.strictObject({ kind: z.literal("host"), machineId: id.nullable() }),
  z.strictObject({ kind: z.literal("materials") }),
]);
export type GoalScope = z.infer<typeof GoalScope>;

export const GoalCreate = z.strictObject({
  title,
  items: z.array(z.strictObject({
    dotId: id, title, description, scope: GoalScope, criteria,
    dependsOn: z.array(z.number().int().nonnegative()).max(15).optional(),
    budgetUsd: z.number().positive().optional(),
  })).min(1).max(16),
});
export const OrderReview = z.strictObject({
  ...address, criterionId: id, status: z.enum(["passed", "failed"]),
  evidence: z.string().trim().min(1).max(4000),
});
export const OrderControl = z.discriminatedUnion("action", [
  z.strictObject({ ...address, action: z.literal("pause") }),
  z.strictObject({ ...address, action: z.literal("resume") }),
  z.strictObject({ ...address, action: z.literal("revise"), description, criteria }),
]);
export const OrderDispatch = z.strictObject({
  ...address, runtimeId: id, preset: z.enum(["read_only", "workspace_write"]), model: id.optional(),
});
const Criterion = z.object({
  id, title: z.string(), status: z.enum(["pending", "passed", "failed", "na"]),
  evidence: z.string().optional(), reviewedAt: z.string().optional(), source: z.enum(["owner", "check"]).optional(),
});
export const ManagedOrder = z.object({
  goalId: id, goalTitle: title, revision, scope: GoalScope,
  dependsOn: z.array(id), paused: z.boolean(), criteria: z.array(Criterion),
  agentId: id.optional(),
  runtimeHash: z.string().optional(),
  history: z.array(z.object({
    revision, description, criteria: z.array(Criterion), agentId: id.optional(), changedAt: z.string(),
  })),
});
export type ManagedOrder = z.infer<typeof ManagedOrder>;
