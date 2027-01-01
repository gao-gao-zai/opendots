// SPDX-License-Identifier: GPL-3.0-or-later
import { GoalCoordination, GoalOrigin } from "./goal-origin.ts";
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

export const ManagedStep = z.strictObject({
  title, kind: z.enum(["execute", "review"]),
  dependsOn: z.array(z.int().nonnegative()).max(15),
});
export type ManagedStep = z.infer<typeof ManagedStep>;
const steps = z.array(ManagedStep).max(16).optional();
export const StepRecord = z.object({
  kind: ManagedStep.shape.kind,
  proof: z.object({
    turnId: id, checkRunId: id.optional(), checkpointCommit: id.optional(), checkTree: id.optional(),
    proofHead: id.optional(), revision: revision.optional(), writer: z.boolean().optional(),
    runtimeHash: id, verifiedAt: z.string(),
  }).optional(),
});
const CriterionRule = z.strictObject({
  checkName: id.optional(), applicableWhen: z.string().trim().min(1).max(500).optional(),
});
export type CriterionRule = z.infer<typeof CriterionRule>;
const criterionRules = z.array(CriterionRule).max(20).optional();
export const GoalFollowUp = z.strictObject({
  goalId: id, revisions: z.array(z.strictObject(address)).min(1).max(16),
});
export type GoalFollowUp = z.infer<typeof GoalFollowUp>;
export const GoalCreate = z.strictObject({
  followUp: GoalFollowUp.optional(),
  // 本人已核对的离线选人预演。仅添加一致性检查，不授予任何执行或审批权限。
  routing: z.strictObject({
    kind: z.literal("preview_read_only"), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }).optional(),
  origin: GoalOrigin.optional(),
  budgetUsd: z.number().positive().optional(), strictBudget: z.boolean().optional(),
  title,
  items: z.array(z.strictObject({
    dotId: id, title, description, scope: GoalScope, criteria, steps, criterionRules,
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
  ...address, criterionId: id, status: z.enum(["passed", "failed", "pending", "na"]),
  evidence: z.string().trim().min(1).max(4000),
});
const reference = z.strictObject({ ...address, criterionId: id });
const summary = z.string().trim().min(1).max(1500);
/** Owner-confirmed minimum result. Structured drafts never copy report or evidence bodies. */
export const DeliverySummaryText = z.string().trim().min(1).max(1000).refine(text =>
  !/(?:[\\/]|```|(?:sk-|ghp_|github_pat_|Bearer\s)[A-Za-z0-9_-]{8,}|-----BEGIN)/im.test(text),
  "交付摘要不能包含路径、网址、代码块或凭据，请只写可披露的成果和限制");
const summaryGrant = {
  sourceSessionId: id, sourceGeneration: revision, coordinatorId: id,
  coordinatorSessionId: id.nullable(), coordinatorGeneration: revision,
};
const DeliverySummary = z.object({
  ...summaryGrant, version: z.int().positive(), sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  summary: DeliverySummaryText, approvedAt: z.string(), clearedAt: z.string().optional(),
});
/** Owner prose alone never releases the original attempt. */
export const RecoveryConclusion = z.strictObject({
  outcome: z.enum(["not_sent", "completed", "stopped", "unknown"]),
  note: z.string().trim().min(1).max(500),
  nativeTurnId: id.optional(), checkpointCommit: id.optional(),
  residualEffects: z.string().trim().min(1).max(500).optional(), nextCheckAt: z.iso.datetime().optional(),
});
export type RecoveryConclusion = z.infer<typeof RecoveryConclusion>;
export const RecoveryWait = z.strictObject({
  turnId: id, effectId: id, attempt: z.int().min(1).max(2),
  nextAttemptAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
});
export const OrderControl = z.discriminatedUnion("action", [
  z.strictObject({ ...address, ...summaryGrant, action: z.literal("approve_summary"),
    expectedVersion: z.int().nonnegative(), sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    summary: DeliverySummaryText, confirmed: z.literal(true) }),
  z.strictObject({ ...address, action: z.literal("revoke_summary"), expectedVersion: z.int().positive() }),
  z.strictObject({ ...address, action: z.literal("clear_evidence"), criterionId: id,
    expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true) }),
  z.strictObject({ ...address, action: z.literal("expire_evidence"), criterionId: id,
    expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true) }),
  z.strictObject({ ...address, action: z.literal("confirm_recovery"), turnId: id, effectId: id,
    expectedSeq: z.int().nonnegative().nullable(), checked: z.literal(true), conclusion: RecoveryConclusion.optional() }),
  z.strictObject({ ...address, action: z.literal("record_recovery_wait"), wait: RecoveryWait.nullable(), turnId: id, effectId: id }),
  z.strictObject({ ...address, action: z.literal("workflow"), runtimeId: id, designModel: id, implementationModel: id,
    priorWorkflowTurns: z.int().positive().optional(),
    reserveUsd: z.number().positive().optional() }),
  z.strictObject({ ...address, action: z.literal("cancel"), revisions: GoalControl.shape.revisions, reason: z.string().trim().min(1).max(500).optional() }),
  z.strictObject({ ...address, action: z.literal("confirm_step"), stepId: id, turnId: id,
    failure: z.string().trim().min(1).max(1000).optional() }),
  z.strictObject({ ...address, action: z.literal("cancel_merge"), mergeId: id }),
  z.strictObject({ ...address, action: z.literal("accept"), dotId: id, generation: revision }),
  z.strictObject({ ...address, action: z.literal("share"), source: reference, summary, confirmed: z.literal(true),
    dotId: id, generation: revision }),
  z.strictObject({ ...address, action: z.literal("revoke"), source: reference }),
  z.strictObject({ ...address, action: z.literal("pause") }),
  z.strictObject({ ...address, action: z.literal("resume") }),
  z.strictObject({ ...address, action: z.literal("revise"), description, criteria, steps, criterionRules,
    expectedSourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    expectedInvestigationFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    reuseWorkflowId: id.optional(), retireWorkflowId: id.optional() }),
]);
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const MergeCheckpoint = z.strictObject({ agentId: id, turnId: id, checkpointCommit: sha });
export const OrderMerge = z.strictObject({
  ...address, mergeVersion: z.int().nonnegative(), sourceBranch: id, targetBranch: id, sourceCommit: sha, targetCommit: sha,
  checkpoints: z.array(MergeCheckpoint).min(1).max(16).optional(),
});
export const OrderReconcileCost = z.strictObject({
  ...address, turnId: id, expectedSeq: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative(), evidence: z.string().trim().min(1).max(500),
});
const RepairPermit = z.strictObject({
  checkId: id, checkVersion: id, budgetUsd: z.number().positive(), expectedExit: z.literal(1),
  strategy: z.enum(["implementation", "compatibility"]),
});
export const OrderDispatch = z.strictObject({
  repair: RepairPermit.optional(),
  requireApproval: z.literal(true).optional(),
  stepId: id.optional(),
  // 省略 defaultModel 兼容旧客户端。null 表示用户核对的是驱动默认模型。
  runtimeVersion: z.strictObject({ accountId: id, updatedAt: id, defaultModel: z.string().nullable().optional() }).optional(),
  reserveUsd: z.number().positive().optional(),
  ...address, runtimeId: id, preset: z.enum(["read_only", "workspace_write"]), model: id.optional(),
});
export type OrderDispatch = z.infer<typeof OrderDispatch>;
const Criterion = z.object({
  rule: CriterionRule.optional(),
  proofHead: id.optional(),
  turnId: id.optional(), checkRunId: id.optional(), checkpointCommit: id.optional(), checkTree: id.optional(),
  id, title: z.string(), status: z.enum(["pending", "passed", "failed", "na"]),
  evidence: z.string().optional(), reviewedAt: z.string().optional(), source: z.enum(["owner", "check"]).optional(),
  evidenceClearedAt: z.string().optional(), evidenceExpiredAt: z.string().optional(),
});
const Accepted = z.object({
  dotId: id, revision, generation: revision, scopeId: id, at: z.string(),
  via: z.enum(["confirm", "dispatch", "review"]),
  dependencies: z.array(z.object({ ...address, criterionIds: z.array(id) })),
});
const Receipt = reference.extend({
  proofHead: id.optional(),
  turnId: id.optional(), checkRunId: id.optional(), checkpointCommit: id.optional(), checkTree: id.optional(),
  sharedAt: z.string(), summaryClearedAt: z.string().optional(),
});
const SharedInput = Receipt.extend({ summary, scopeId: id, generation: revision, sourceSessionId: id });
export type SharedInput = z.infer<typeof SharedInput>;

/** Previous owner decisions within this plan. These gate later launches only.
 * A predecessor never grants access to the order text or working directory. */
export const PlanPredecessors = z.array(z.strictObject({
  workOrderId: id, agentId: id, revision, index: z.int().nonnegative().max(63),
  version: z.string().regex(/^[a-f0-9]{64}$/),
})).min(1).max(15);

export const ManagedOrder = z.object({
  /** New approvals are never inferred from old acceptance, receipts or remote permits. */
  planApproval: z.object({
    priorChecks: PlanPredecessors.optional(),
    planId: z.uuid(), version: z.string().regex(/^[a-f0-9]{64}$/),
    index: z.int().nonnegative(), expires: z.number().int().positive(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/), revision, runtimeId: id,
    targetFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    runtimeVersion: z.object({
      accountId: id, updatedAt: id, defaultModel: z.string().nullable(), loginGeneration: z.uuid().nullable(),
    }),
  }).optional(),
  retryWait: RecoveryWait.optional(),
  recovery: z.object({ turnId: id, effectId: id, detectedAt: z.string(), confirmedAt: z.string().optional(),
    generation: z.int().nonnegative().optional(), notSent: z.literal(true).optional(), conclusion: RecoveryConclusion.optional(), reviewedAt: z.string().optional(),
  }).optional(),
  repairUsed: z.literal(true).optional(),
  repair: RepairPermit.extend({
    revision, agentId: id, expiresAt: z.string(), state: z.enum(["armed", "held", "used"]),
    reason: z.string().optional(), failedTurn: id.optional(), failedCheck: id.optional(), head: id.optional(),
    retryTurn: id.optional(), generation: revision.optional(),
  }).optional(),
  coordination: GoalCoordination.optional(),
  deliverySummaryVersion: z.int().nonnegative().optional(), deliverySummary: DeliverySummary.optional(),
  previousGoal: z.strictObject({ goalId: id, workOrderId: id }).optional(),
  /** 建单时的 SSH 身份、项目与目录指纹。旧单缺失时仍核对接单凭据。 */
  remoteTarget: z.string().length(64).optional(),
  mergeVersion: z.int().nonnegative().optional(),
  goalBudgetUsd: z.number().positive().optional(), strictBudget: z.boolean().optional(), allowMerge: z.boolean().optional(),
  goalId: id, goalTitle: title, revision, scope: GoalScope, members: z.array(id).optional(),
  replaces: id.optional(), supersededBy: id.optional(),
  accepted: Accepted.optional(), inputs: z.array(SharedInput).optional(), blockedBy: z.string().optional(), changedHead: id.optional(),
  originPermits: z.array(z.string().max(512)).max(2).optional(),
  dependsOn: z.array(id), paused: z.boolean(), criteria: z.array(Criterion),
  /** Last verified writer. A later independent reader must not replace its artifact. */
  artifactAgentId: id.optional(),
  /** 上一步核对过的 HEAD，在下一步启动前保留。 */
  verifiedHead: id.optional(),
  workflowReserveUsd: z.number().positive().optional(),
  /** 累计已占用的专用操作次数，随改派继承。重验仅可引用已完成的那份工作流。 */
  workflowTurnsUsed: z.int().positive().optional(),
  reuseWorkflowId: id.optional(),
  agentId: id.optional(),
  runtimeHash: z.string().optional(),
  executionSessionId: id.optional(),
  history: z.array(z.object({
    // Historical snapshots may predate managed input validation or have redacted text.
    steps: z.array(z.object({ title: z.string(), agentIds: z.array(id), managed: StepRecord.optional() })).optional(),
    revision, description: z.string(), criteria: z.array(Criterion), agentId: id.optional(), changedAt: z.string(),
    accepted: Accepted.optional(), inputs: z.array(Receipt).optional(), reason: z.string().optional(),
  })),
});
export type ManagedOrder = z.infer<typeof ManagedOrder>;

/** 审批预览和服务端使用相同的稳定顺序。服务端还须逐一复核原轮次。 */
export function mergeCheckpoints(plan: WorkOrder["plan"], m: ManagedOrder): z.infer<typeof MergeCheckpoint>[] {
  if (plan.length) return plan.flatMap(step => {
    const proof = step.managed?.proof;
    const agentId = step.agentIds[0];
    return step.status === "done" && agentId && proof?.writer && proof.revision === m.revision && proof.checkpointCommit
      ? [{ agentId, turnId: proof.turnId, checkpointCommit: proof.checkpointCommit }] : [];
  });
  const agentId = m.artifactAgentId ?? m.agentId;
  const c = m.criteria[0];
  return agentId && c?.turnId && c.checkpointCommit ? [{ agentId, turnId: c.turnId, checkpointCommit: c.checkpointCommit }] : [];
}

export function satisfied(c: ManagedOrder["criteria"][number]) {
  if (c.evidenceClearedAt || c.evidenceExpiredAt) return false;
  return c.status === "passed" || (c.status === "na" && !!c.rule?.applicableWhen && !!c.reviewedAt);
}

/** 原验收结论留档。复用时同时核对前置链，不能经由已完成的中间任务绕过清除。 */
export function evidenceCleared(m: ManagedOrder, lookup: (id: string) => ManagedOrder | undefined): boolean {
  const pending = [m];
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current.criteria.some(c => c.evidenceClearedAt || c.evidenceExpiredAt) || current.inputs?.some(i => i.summaryClearedAt)) return true;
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
  let completed = 0, failed = 0, canceled = 0, paused = 0, missing = 0, unconfirmed = 0;
  for (const key of ids) {
    const o = byId.get(key);
    if (!o?.managed) missing++;
    else if (o.managed.recovery && !o.managed.recovery.confirmedAt) unconfirmed++;
    else if ((o.managed.blockedBy || o.managed.changedHead || evidenceCleared(o.managed, id => byId.get(id)?.managed)) && o.status !== "canceled") missing++;
    else if (o.status === "completed" && o.managed.criteria.length && o.managed.criteria.every(satisfied)) completed++;
    else if (o.status === "canceled") canceled++;
    else if (o.status === "failed" || o.status === "rejected" || o.managed.criteria.some(c => c.status === "failed") ||
        o.plan.some(s => s.managed && s.status === "blocked")) failed++;
    else if (o.managed.paused) paused++;
  }
  const pending = total - completed - canceled - failed;
  const status = !total || missing ? "blocked" : completed === total ? "completed" : canceled === total ? "canceled" :
    completed && (failed || canceled || pending) ? "partial" : failed || canceled || unconfirmed ? "blocked" : paused === pending ? "paused" : "working";
  return { status, total, completed, failed, pending, canceled, unconfirmed } as const;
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
    const waiting = m.dependsOn.some(key => indexed.get(key)?.status !== "completed" || indexed.get(key)?.managed?.changedHead);
    const status = m.recovery && !m.recovery.confirmedAt ? "执行结果待核实，请在主控核对原轮次" :
      order.status === "canceled" ? "已取消" : evidenceCleared(m, key => indexed.get(key)?.managed)
      ? (order.status === "completed" ? "已验收，证据已清除或过期，当前无法复核" : "证据已清除或过期，当前无法复核")
      : m.changedHead ? "提交变化，原证据失效" : m.blockedBy ? "前置材料失效，待修订" : order.status === "completed" && m.criteria.every(satisfied)
      ? "已验收" : failed.length ? "验收未通过" : order.status === "failed" ? "执行失败" : order.status === "rejected" ? "已拒单" :
      order.plan.some(s => s.managed && s.status === "blocked") ? "步骤受阻" : m.paused ? "暂停中" : waiting ? "等待前置项" :
      unchecked.some(c => c.reviewedAt) ? "部分未检查，待补验" :
      m.agentId ? "已派发，待核对结果" : m.accepted ? "已接单" : "待接单";
    return { id, title: order.title, revision: m.revision, status, passed: passed.length,
      notApplicable: m.criteria.filter(c => c.status === "na").map(c => c.title),
      total: m.criteria.length, checks, failed: failed.map(c => c.title), unchecked: unchecked.map(c => c.title) };
  });
  return { state, rows };
}
