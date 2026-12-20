// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import type { Project, WorkOrder, Workspace } from "./entities.ts";
import type { Machine } from "./machine.ts";
import { sha256Hex } from "./sha256.ts";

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

export function remoteTargetVersion(machine: Machine, project?: Project | null, ws?: Workspace | null) {
  return sha256Hex(JSON.stringify([machine.id, machine.identity?.machineIdHash, machine.identity?.uid,
    [...machine.hostKeys].sort(), project?.id, project?.rootPath, ws?.id, ws?.path, ws?.branch]));
}

export const GoalCreate = z.strictObject({
  budgetUsd: z.number().positive().optional(), strictBudget: z.boolean().optional(),
  title,
  items: z.array(z.strictObject({
    dotId: id, title, description, scope: GoalScope, criteria,
    expectedRemoteTarget: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    dependsOn: z.array(z.number().int().nonnegative()).max(15).optional(),
    allowMerge: z.boolean().optional(), budgetUsd: z.number().positive().optional(),
  })).min(1).max(16),
});
export const GoalControl = z.strictObject({
  goalId: id, action: z.enum(["pause", "resume", "cancel"]),
  revisions: z.array(z.strictObject(address)).min(1).max(16),
});
export const OrderReassign = z.strictObject({
  ...address, item: GoalCreate.shape.items.element.omit({ dependsOn: true }),
});
export const OrderReview = z.strictObject({
  ...address, criterionId: id, status: z.enum(["passed", "failed"]),
  evidence: z.string().trim().min(1).max(4000),
});
const reference = z.strictObject({ ...address, criterionId: id });
const summary = z.string().trim().min(1).max(1500);
export const OrderControl = z.discriminatedUnion("action", [
  z.strictObject({ ...address, action: z.literal("cancel_merge"), mergeId: id }),
  z.strictObject({ ...address, action: z.literal("accept"), dotId: id, generation: revision }),
  z.strictObject({ ...address, action: z.literal("share"), source: reference, summary, confirmed: z.literal(true),
    dotId: id, generation: revision }),
  z.strictObject({ ...address, action: z.literal("revoke"), source: reference }),
  z.strictObject({ ...address, action: z.literal("pause") }),
  z.strictObject({ ...address, action: z.literal("resume") }),
  z.strictObject({ ...address, action: z.literal("revise"), description, criteria }),
]);
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const OrderMerge = z.strictObject({
  ...address, mergeVersion: z.int().nonnegative(), sourceBranch: id, targetBranch: id, sourceCommit: sha, targetCommit: sha,
});
export const OrderReconcileCost = z.strictObject({
  ...address, turnId: id, expectedSeq: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative(), evidence: z.string().trim().min(1).max(500),
});
export const OrderDispatch = z.strictObject({
  reserveUsd: z.number().positive().optional(),
  ...address, runtimeId: id, preset: z.enum(["read_only", "workspace_write"]), model: id.optional(),
});
const Criterion = z.object({
  turnId: id.optional(), checkRunId: id.optional(), checkpointCommit: id.optional(), checkTree: id.optional(),
  id, title: z.string(), status: z.enum(["pending", "passed", "failed", "na"]),
  evidence: z.string().optional(), reviewedAt: z.string().optional(), source: z.enum(["owner", "check"]).optional(),
  evidenceClearedAt: z.string().optional(),
});
const Accepted = z.object({
  dotId: id, revision, generation: revision, scopeId: id, at: z.string(),
  via: z.enum(["confirm", "dispatch", "review"]),
  dependencies: z.array(z.object({ ...address, criterionIds: z.array(id) })),
});
const Receipt = reference.extend({
  turnId: id.optional(), checkRunId: id.optional(), checkpointCommit: id.optional(), checkTree: id.optional(),
  sharedAt: z.string(), summaryClearedAt: z.string().optional(),
});
const SharedInput = Receipt.extend({ summary, scopeId: id, generation: revision, sourceSessionId: id });
export type SharedInput = z.infer<typeof SharedInput>;

export const ManagedOrder = z.object({
  /** 建单时的 SSH 身份、项目与目录指纹。旧单缺失时仍核对接单凭据。 */
  remoteTarget: z.string().length(64).optional(),
  mergeVersion: z.int().nonnegative().optional(),
  goalBudgetUsd: z.number().positive().optional(), strictBudget: z.boolean().optional(), allowMerge: z.boolean().optional(),
  goalId: id, goalTitle: title, revision, scope: GoalScope, members: z.array(id).optional(),
  replaces: id.optional(), supersededBy: id.optional(),
  accepted: Accepted.optional(), inputs: z.array(SharedInput).optional(), blockedBy: z.string().optional(), changedHead: id.optional(),
  originPermits: z.array(z.string().max(512)).max(2).optional(),
  dependsOn: z.array(id), paused: z.boolean(), criteria: z.array(Criterion),
  agentId: id.optional(),
  runtimeHash: z.string().optional(),
  executionSessionId: id.optional(),
  history: z.array(z.object({
    // Historical snapshots may predate managed input validation or have redacted text.
    revision, description: z.string(), criteria: z.array(Criterion), agentId: id.optional(), changedAt: z.string(),
    accepted: Accepted.optional(), inputs: z.array(Receipt).optional(), reason: z.string().optional(),
  })),
});
export type ManagedOrder = z.infer<typeof ManagedOrder>;

/** 原验收结论留档。复用时同时核对前置链，不能经由已完成的中间任务绕过清除。 */
export function evidenceCleared(m: ManagedOrder, lookup: (id: string) => ManagedOrder | undefined): boolean {
  const pending = [m];
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current.criteria.some(c => c.evidenceClearedAt) || current.inputs?.some(i => i.summaryClearedAt)) return true;
    for (const id of current.dependsOn) {
      if (seen.has(id)) continue;
      seen.add(id);
      const parent = lookup(id);
      if (parent?.goalId === m.goalId) pending.push(parent);
    }
  }
  return false;
}

export function goalSummary(orders: readonly WorkOrder[]) {
  const group = orders.find(o => o.managed && !o.managed.supersededBy)?.managed;
  const byId = new Map(orders.filter(o => group && o.managed?.goalId === group.goalId && !o.managed.supersededBy).map(o => [o.id, o]));
  const ids = group?.members ?? [...byId.keys()];
  const total = ids.length;
  let completed = 0, failed = 0, canceled = 0, paused = 0, missing = 0;
  for (const key of ids) {
    const o = byId.get(key);
    if (!o?.managed) missing++;
    else if (o.managed.blockedBy && o.status !== "canceled") missing++;
    else if (o.status === "completed" && o.managed.criteria.length && o.managed.criteria.every(c => c.status === "passed")) completed++;
    else if (o.status === "canceled") canceled++;
    else if (o.status === "failed" || o.status === "rejected" || o.managed.criteria.some(c => c.status === "failed")) failed++;
    else if (o.managed.paused) paused++;
  }
  const pending = total - completed - canceled - failed;
  const status = !total || missing ? "blocked" : completed === total ? "completed" : canceled === total ? "canceled" :
    completed && (failed || canceled) ? "partial" : failed || canceled ? "blocked" : paused === pending ? "paused" : "working";
  return { status, total, completed, failed, pending, canceled } as const;
}

/** Summarize exactly one complete, authorized group. No model text or raw records. */
export function goalReport(orders: readonly WorkOrder[]) {
  const active = orders.filter(o => o.managed && !o.managed.supersededBy);
  const root = active[0]?.managed;
  if (!root?.members?.length || active.length !== root.members.length) return null;
  const indexed = new Map(active.map(o => [o.id, o]));
  if (root.members.some(key => {
    const m = indexed.get(key)?.managed;
    return !m || m.goalId !== root.goalId || m.members?.length !== root.members?.length ||
      m.members?.some((value, i) => value !== root.members?.[i]);
  })) return null;
  const state = goalSummary(active);
  const rows = root.members.map(id => {
    const order = indexed.get(id)!;
    const m = order.managed!;
    const passed = m.criteria.filter(c => c.status === "passed");
    const failed = m.criteria.filter(c => c.status === "failed");
    const unchecked = m.criteria.filter(c => c.status === "pending");
    const checks = new Set(passed.map(c => c.checkRunId).filter(Boolean)).size;
    const waiting = m.dependsOn.some(key => indexed.get(key)?.status !== "completed");
    const status = order.status === "canceled" ? "已取消" : evidenceCleared(m, key => indexed.get(key)?.managed)
      ? (order.status === "completed" ? "已验收，证据已清除，当前无法复核" : "证据已清除，当前无法复核")
      : m.blockedBy ? "前置材料失效，待修订" : order.status === "completed" && passed.length === m.criteria.length
      ? "已验收" : failed.length ? "验收未通过" : m.paused ? "暂停中" : waiting ? "等待前置项" :
      m.agentId ? "已派发，待核对结果" : m.accepted ? "已接单" : "待接单";
    return { id, title: order.title, revision: m.revision, status, passed: passed.length,
      total: m.criteria.length, checks, failed: failed.map(c => c.title), unchecked: unchecked.map(c => c.title) };
  });
  return { state, rows };
}
