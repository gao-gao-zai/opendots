// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { DeliverySummaryText, evidenceCleared, ManagedStep, satisfied } from "./goals.ts";
import { sha256Hex } from "./sha256.ts";
import type { Agent, AgentTurn, CheckRun, WorkOrder } from "./entities.ts";
import type { ManagedBinding } from "./managed-context.ts";

const note = z.string().trim().min(1).max(500);
/** A suggestion contains no account, runtime, permission, budget or command fields. */
export const StepPlanProposal = z.strictObject({
  reason: note,
  steps: z.array(ManagedStep.extend({
    criteria: z.array(z.int().min(1).max(20)).min(1).max(20),
    expectedEvidence: note,
    writeArea: z.string().trim().min(1).max(300).optional(),
    sharedInterface: z.string().trim().min(1).max(300).optional(),
  })).min(1).max(16),
}).superRefine((value, ctx) => {
  let reviewed = false;
  value.steps.forEach((step, i) => {
    if (new Set(step.dependsOn).size !== step.dependsOn.length || step.dependsOn.some(n => n >= i))
      ctx.addIssue({ code: "custom", path: ["steps", i, "dependsOn"], message: "只能依赖更早的不同步骤" });
    if (new Set(step.criteria).size !== step.criteria.length)
      ctx.addIssue({ code: "custom", path: ["steps", i, "criteria"], message: "验收项不能重复" });
    if (step.kind === "review" && (!step.dependsOn.length || step.writeArea))
      ctx.addIssue({ code: "custom", path: ["steps", i], message: "独立只读审查需要前置产物，不能填写写入区" });
    if (reviewed && step.kind === "execute")
      ctx.addIssue({ code: "custom", path: ["steps", i], message: "独立审查后不能安排写入执行步骤" });
    reviewed ||= step.kind === "review";
  });
});
export type StepPlanProposal = z.infer<typeof StepPlanProposal>;

const id = z.string().min(1).max(256);
export const StepPlanDraft = z.strictObject({
  kind: z.literal("opendots.step-plan.v1"),
  workOrderId: id, revision: z.int().positive(), dotId: id, goalId: id,
  sessionId: id, generation: z.int().positive(), scopeId: id,
  sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  proposal: StepPlanProposal,
});
export type StepPlanDraft = z.infer<typeof StepPlanDraft>;

function stepPlanUnavailable(order: WorkOrder): string | null {
  const m = order.managed;
  if (!m || m.supersededBy || ["completed", "failed", "rejected", "canceled"].includes(order.status)) return "任务已结束或改派";
  if (m.changedHead || m.blockedBy) return "任务产物或前置材料已变化，请先核对并修订";
  if (m.recovery && !m.recovery.confirmedAt) return "请先核实原执行轮次，不要重发";
  if (order.plan.some(s => s.status === "in_progress")) return "请先停止并核实正在执行的步骤";
  if (m.workflowTurnsUsed || order.executionPolicy.strategy === "workflow") return "专用分工必须沿用专用审批，不能改为通用步骤";
  if (m.scope.kind === "materials" || (m.scope.kind === "project" && !m.scope.workspaceId)) return "执行步骤需要固定工作区或电脑";
  return null;
}

export function stepPlanProblem(order: WorkOrder, proposal: StepPlanProposal): string | null {
  const unavailable = stepPlanUnavailable(order);
  if (unavailable) return unavailable;
  const m = order.managed!;
  if (m.scope.kind !== "project" && proposal.steps.some(s => s.kind === "review")) return "独立审查需要固定项目工作区";
  if (proposal.steps.some(s => s.criteria.some(i => i > m.criteria.length))) return "建议引用了本单不存在的验收项";
  const covered = new Set(proposal.steps.flatMap(s => s.criteria));
  if (!m.criteria.length || m.criteria.some((_, i) => !covered.has(i + 1))) return "建议没有覆盖全部原验收项，请补全草案";
  return null;
}

export function stepDraftMatches(draft: StepPlanDraft, binding: ManagedBinding): boolean {
  return !binding.audience && (["workOrderId", "revision", "dotId", "goalId", "sessionId", "generation", "scopeId"] as const)
    .every(key => draft[key] === binding[key]);
}

/** Only the trusted tool path should encode this envelope. Free text is never sufficient authority. */
export function decodeStepDraft(text: string): StepPlanDraft | null {
  if (text.length > 30000) return null;
  try {
    const parsed = StepPlanDraft.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export type CoordinationEvidence = { workOrderId: string; turn?: AgentTurn; run?: CheckRun;
  awaitingPlanLaunch?: boolean; queueReason?: Agent["queuedReason"]; previousFailed?: boolean;
  related?: { stepId: string; turn: AgentTurn; run?: CheckRun }[] };

/** Current plan participants only; never historical or unrelated agents. */
export function coordinationAgentIds(order: WorkOrder): string[] {
  const m = order.managed;
  if (!m) return [];
  return [...new Set([m.agentId, ...order.plan.filter(s => s.managed &&
    (s.managed.proof ? s.managed.proof.revision === m.revision : s.status !== "done"))
    .map(s => s.agentIds[0])].filter((id): id is string => !!id))];
}

/** Shared collector for core, server and owner UI. Bodies stay on the source order. */
export function coordinationEvidence(order: WorkOrder, turns: readonly AgentTurn[], runs: readonly CheckRun[],
  queueReason?: Agent["queuedReason"], agent?: Agent): CoordinationEvidence {
  const m = order.managed;
  const latest = (agentId?: string) => turns.filter(t => agentId && t.agentId === agentId && t.workOrderId === order.id)
    .sort((a, b) => b.ordinal - a.ordinal || b.id.localeCompare(a.id));
  const check = (t: AgentTurn | undefined) => t?.checkRunId ? runs.find(r => r.id === t.checkRunId &&
    r.turnId === t.id && r.agentId === t.agentId && r.kind === "check" && m?.scope.kind === "project" &&
    r.workspaceId === m.scope.workspaceId) : undefined;
  const failed = (t?: AgentTurn) => {
    const r = check(t);
    return !!t && (t.status === "failed" || t.status === "interrupted" || t.report?.status === "failed" ||
      !!t.checkpointError || !!t.scope?.outOfScope.length || !!r &&
      (["failed", "timed_out", "cancelled"].includes(r.status) || r.results.some(c => c.status !== "passed")));
  };
  const current = latest(m?.agentId), turn = current[0];
  const participants = coordinationAgentIds(order);
  const related = order.plan.flatMap(step => {
    const agentId = step.agentIds[0];
    if (!agentId || agentId === m?.agentId || !participants.includes(agentId)) return [];
    const t = latest(agentId)[0];
    return t ? [{ stepId: step.id, turn: t, run: check(t) }] : [];
  });
  const awaitingPlanLaunch = !!m?.planApproval && m.planApproval.revision === m.revision && !turn &&
    agent?.workOrderId === order.id && agent.id === m.agentId && agent.status === "queued" && !agent.currentTurnId && !agent.briefSent;
  return { workOrderId: order.id, turn, run: check(turn), queueReason, ...(awaitingPlanLaunch && { awaitingPlanLaunch }),
    previousFailed: participants.some(id => { const attempts = latest(id); return attempts.length > 1 && failed(attempts[0]) && failed(attempts[1]); }),
    ...(related.length && { related }) };
}

/** Exact source cursor; hashes may use private material, but never expose its body. */
export function deliverySummaryFingerprint(order: WorkOrder, evidence?: CoordinationEvidence): string | null {
  const m = order.managed;
  if (!m || m.supersededBy || m.changedHead || m.blockedBy || m.criteria.some(c => c.evidenceClearedAt || c.evidenceExpiredAt) ||
      m.inputs?.some(i => i.summaryClearedAt) || (m.recovery && !m.recovery.confirmedAt) ||
      !m.criteria.some(c => c.reviewedAt && c.source && (c.evidence?.trim() || c.checkRunId)) ||
      ["canceled", "rejected"].includes(order.status)) return null;
  const t = evidence?.turn, r = evidence?.run;
  if (m.agentId && (!t || evidence?.workOrderId !== order.id || t.workOrderId !== order.id || t.agentId !== m.agentId ||
      t.status === "running" || t.finishLost || (t.checkRunId && (!r || r.id !== t.checkRunId || r.turnId !== t.id ||
      r.agentId !== t.agentId || r.kind !== "check" || m.scope.kind !== "project" || r.workspaceId !== m.scope.workspaceId || r.status === "running")))) return null;
  return taskEvidenceFingerprint(order, evidence);
}

/** Exact bounded task evidence cursor. Never returns the hashed private bodies. */
export function taskSourceFingerprint(order: WorkOrder, evidence?: CoordinationEvidence, disclosed?: string): string | null {
  const base = taskEvidenceFingerprint(order, evidence), m = order.managed;
  if (!base || !m) return null;
  // A draft is tied to the grant used to generate it. Grant approval itself only binds the underlying evidence.
  return sha256Hex(JSON.stringify([base, m.deliverySummaryVersion ?? 0, disclosed && m.deliverySummary, disclosed]));
}

function taskEvidenceFingerprint(order: WorkOrder, evidence?: CoordinationEvidence): string | null {
  const m = order.managed;
  if (!m) return null;
  const t = evidence?.turn, r = evidence?.run;
  return sha256Hex(JSON.stringify([order.id, order.dotId, order.status, order.description, order.plan, m.goalId, m.revision,
    m.scope, m.criteria, m.inputs, m.dependsOn, m.agentId, m.artifactAgentId, m.verifiedHead, m.paused,
    m.accepted, m.recovery, m.runtimeHash, m.executionSessionId,
    t && [t.id, t.agentId, t.workOrderId, t.ordinal, t.status, t.report, t.failure, t.checkRunId, t.checkpointCommit,
      t.checkpointUnchangedHead, t.finishLost, t.checkpointError, t.scope, t.startedAt, t.completedAt],
    r && [r.id, r.status, r.results, r.headCommit, r.tree, r.completedAt], !!evidence?.previousFailed, evidence?.queueReason ?? undefined,
    evidence?.related?.map(({ stepId, turn, run }) => [stepId, turn.id, turn.agentId, turn.workOrderId, turn.ordinal,
      turn.status, turn.report, turn.failure, turn.finishLost, turn.checkpointError, turn.checkpointCommit,
      turn.checkpointUnchangedHead, turn.startedAt, turn.completedAt,
      turn.checkRunId, turn.scope, run && [run.id, run.turnId, run.agentId, run.workspaceId, run.status,
        run.results, run.headCommit, run.tree, run.completedAt]])]));
}

export type DeliverySummaryGrant = { sourceSessionId: string; sourceGeneration: number; coordinatorId: string;
  coordinatorSessionId: string | null; coordinatorGeneration: number };
/** All consumers must validate live grants; an old copy or a matching status is insufficient. */
export function approvedDeliverySummary(order: WorkOrder, grant: DeliverySummaryGrant, evidence?: CoordinationEvidence): string | undefined {
  const m = order.managed, summary = m?.deliverySummary;
  if (!m || !summary || summary.clearedAt || summary.version !== m.deliverySummaryVersion ||
      !(["sourceSessionId", "sourceGeneration", "coordinatorId", "coordinatorSessionId", "coordinatorGeneration"] as const)
        .every(key => summary[key] === grant[key]) || m.coordination?.coordinatorId !== grant.coordinatorId ||
      summary.sourceFingerprint !== deliverySummaryFingerprint(order, evidence)) return;
  return DeliverySummaryText.safeParse(summary.summary).data;
}
export type CoordinationStep = { id: string; title: string; state: "done" | "ready" | "waiting" | "running" | "blocked"; reason: string };
export type CoordinationRow = {
  id: string; title: string; revision: number;
  state: "delivered" | "canceled" | "failed" | "blocked" | "waiting" | "paused" | "ready" | "running" | "review";
  reasons: string[]; next: string; dependencies: { id: string; title: string; ready: boolean }[];
  steps: CoordinationStep[]; passed: string[]; failed: string[]; unchecked: string[]; notApplicable: string[];
  references: { criterion: string; turnId?: string; checkRunId?: string; commit?: string; tree?: string }[];
  diagnosis: CoordinationDiagnosis;
};

/** Presentation-only. This does not grant permission to accept, dispatch, share or finish work. */
export function taskCoordination(orders: readonly WorkOrder[], evidence?: CoordinationEvidence | readonly CoordinationEvidence[]) {
  const active = orders.filter(o => o.managed && !o.managed.supersededBy);
  const root = active[0]?.managed;
  if (!root) return null;
  const ids = root.members?.length ? root.members : active.length === 1 ? [active[0]!.id] : [];
  const index = new Map(active.map(o => [o.id, o]));
  const complete = !!ids.length && ids.length <= 16 && new Set(ids).size === ids.length && index.size === active.length && active.length === ids.length &&
    ids.every(id => index.has(id)) && active.every(o => o.managed!.goalId === root.goalId &&
      JSON.stringify(o.managed!.members ?? [o.id]) === JSON.stringify(ids));
  if (!complete) return { complete: false as const, rows: [], conflicts: [], delivered: 0, total: ids.length || active.length,
    status: "任务目录不完整，无法判断依赖或整体交付" };
  const evidences: readonly CoordinationEvidence[] = !evidence ? [] : "workOrderId" in evidence ? [evidence] : evidence;
  const platformConflict = (o: WorkOrder): boolean => {
    const m = o.managed!;
    const e = evidences.find(entry => entry.workOrderId === o.id);
    const turn = e?.turn, run = e?.run;
    if (!turn || !run) return false;
    const bound = turn.workOrderId === o.id && turn.agentId === m.agentId && run.agentId === turn.agentId &&
      run.kind === "check" && run.turnId === turn.id && turn.checkRunId === run.id && m.scope.kind === "project" &&
      run.workspaceId === m.scope.workspaceId;
    return !!(bound && turn.report?.status === "done" && (run.status === "failed" || run.status === "timed_out" || run.status === "cancelled" ||
      run.results.some(r => r.status !== "passed")));
  };
  const lookup = (id: string) => index.get(id)?.managed;
  const failedExecution = (o: WorkOrder): boolean => {
    const m = o.managed!, e = evidences.find(e => e.workOrderId === o.id), t = e?.turn, r = e?.run;
    if (!t || t.workOrderId !== o.id || !m.agentId || t.agentId !== m.agentId) return false;
    if (t.status === "failed" || t.status === "interrupted" || t.report?.status === "failed" || t.finishLost || t.checkpointError || t.scope?.outOfScope.length) return true;
    return !!(r && r.id === t.checkRunId && r.turnId === t.id && r.agentId === t.agentId && r.kind === "check" &&
      m.scope.kind === "project" && r.workspaceId === m.scope.workspaceId &&
      (["failed", "timed_out", "cancelled"].includes(r.status) || r.results.some(c => c.status !== "passed") ||
        (r.headCommit && t.checkpointCommit && r.headCommit !== t.checkpointCommit)));
  };
  const participantProblem = (o: WorkOrder) => taskDiagnosis(o, evidences.find(e => e.workOrderId === o.id))
    .signals.some(s => ["failed", "conflict", "stale", "unknown"].includes(s));
  const hasRecordedEvidence = (c: NonNullable<WorkOrder["managed"]>["criteria"][number]) => c.status !== "passed" ||
    !!(c.source && c.reviewedAt && (c.source === "check" ? c.checkRunId : c.evidence?.trim()));
  const inputProblem = (o: WorkOrder): boolean => (o.managed!.inputs ?? []).some(input => {
    const source = index.get(input.workOrderId)?.managed;
    const criterion = source?.criteria.find(c => c.id === input.criterionId);
    return !o.managed!.dependsOn.includes(input.workOrderId) || !source || source.revision !== input.revision ||
      !criterion || !satisfied(criterion) || (criterion.evidenceClearedAt || criterion.evidenceExpiredAt) || input.summaryClearedAt ||
      (["turnId", "checkRunId", "checkpointCommit", "proofHead", "checkTree"] as const).some(key => criterion[key] !== input[key]);
  });
  // One report reads an immutable group. Resolve a shared predecessor once,
  // including failed proofs. Never retain a verdict across reports or revisions.
  const ready = new Map<string, boolean>();
  const upstreamReady = (id: string, path = new Set<string>()): boolean => {
    if (path.has(id)) return false;
    const known = ready.get(id);
    if (known !== undefined) return known;
    const nextPath = new Set(path).add(id);
    const o = index.get(id), m = o?.managed;
    const valid = !!(o && m && o.status === "completed" && m.criteria.length && m.criteria.every(satisfied) && m.criteria.every(hasRecordedEvidence) &&
      !m.changedHead && !m.blockedBy && !m.paused && !(m.recovery && !m.recovery.confirmedAt) && !evidenceCleared(m, lookup) &&
      !platformConflict(o) && !failedExecution(o) && !participantProblem(o) && !inputProblem(o) && new Set(m.dependsOn).size === m.dependsOn.length &&
      o.plan.every(s => s.status === "done" && s.managed?.proof?.revision === m.revision) &&
      m.dependsOn.every(parent => upstreamReady(parent, nextPath)));
    ready.set(id, valid);
    return valid;
  };
  const cycle = (start: string, id: string, seen = new Set<string>()): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    return (lookup(id)?.dependsOn ?? []).some(parent => parent === start || cycle(start, parent, seen));
  };
  const rows: CoordinationRow[] = ids.map(id => {
    const o = index.get(id)!, m = o.managed!;
    const reasons: string[] = [];
    const dependencies = m.dependsOn.map(key => ({ id: key, title: index.get(key)?.title ?? "缺失的前置任务", ready: upstreamReady(key) }));
    const steps: CoordinationStep[] = o.plan.map(s => {
      const missing = s.dependsOn.filter(key => !o.plan.some(p => p.id === key && p.status === "done" &&
        p.managed?.proof?.revision === m.revision));
      const proof = s.managed?.proof;
      const done = s.status === "done" && proof?.revision === m.revision;
      const state = s.status === "blocked" || (s.status === "done" && !done) ? "blocked" : done ? "done" :
        s.status === "in_progress" ? "running" : missing.length ? "waiting" : "ready";
      return { id: s.id, title: s.title, state, reason: state === "blocked" ? "本步失败或缺少本版核对依据，请修订后重验" :
        state === "waiting" ? "等待本人核对前置步骤：" + missing.map(key => o.plan.find(p => p.id === key)?.title ?? "缺失步骤").join("、") :
        state === "running" ? "已派发，等待结束与本人核对" : state === "done" ? "已有本版核对记录" : "步骤依赖已满足，仍需本人选择执行器并确认" };
    });
    const passed = m.criteria.filter(c => c.status === "passed").map(c => c.title);
    const failed = m.criteria.filter(c => c.status === "failed").map(c => c.title);
    const unchecked = m.criteria.filter(c => c.status === "pending").map(c => c.title);
    const na = m.criteria.filter(c => c.status === "na");
    if (cycle(id, id)) reasons.push("依赖成环，需先修订顺序");
    if (new Set(m.dependsOn).size !== m.dependsOn.length || m.dependsOn.some(key => !index.has(key))) reasons.push("前置任务缺失或重复，不能判为就绪");
    if (m.recovery && !m.recovery.confirmedAt) reasons.push("原执行结果待核实，不能重发");
    if (m.changedHead) reasons.push("产物版本已变化，原证据失效");
    if (m.blockedBy) reasons.push("前置材料失效，需修订并重新确认交接");
    if (inputProblem(o)) reasons.push("已引用摘要的来源版本或产物与当前记录不符，请重新确认最小交接");
    if (evidenceCleared(m, lookup)) reasons.push("本单或前置证据已清除或过期，当前无法复核");
    if (na.some(c => !satisfied(c))) reasons.push("不适用项缺少适用条件或本人核对记录");
    if (!m.criteria.every(hasRecordedEvidence)) reasons.push("通过记录缺少来源、核对时间或依据；旧版未记录不能当作当前可复核成果");
    if (o.status === "completed" && (!m.criteria.length || !m.criteria.every(satisfied))) reasons.push("结束状态与验收记录冲突，不能计入交付");
    if (platformConflict(o))
      reasons.push("Agent 自述完成与关联平台检查不通过冲突，以平台结果为准；先核对同一版本、环境和时间，再作最小复查");
    else if (failedExecution(o)) reasons.push("本版执行、收尾或平台检查失败，原通过记录不能替代本轮结果；请核对失败与原始依据");
    const participantDiagnosis = taskDiagnosis(o, evidences.find(e => e.workOrderId === o.id));
    const pendingExecution = participantDiagnosis.execution?.status === "running" || participantDiagnosis.execution?.checkStatus === "running";
    if (!reasons.length && o.status === "completed" && participantDiagnosis.signals.some(s => ["unknown", "stale"].includes(s)))
      reasons.push("本版执行轮次、关联检查或收尾尚未核实，原通过记录不能计入交付");
    if (participantDiagnosis.comparisons?.some(c => c.verdict === "conflict"))
      reasons.push("本版多名 Agent 的结论有冲突，先核对相同产物和检查依据，不按人数或最后发言判定通过");
    if (participantDiagnosis.comparisons?.some(c => c.verdict === "unverified"))
      reasons.push("专业 Agent 的版本或收尾待核实，不能把不同产物的结论合并为通过");
    const waiting = dependencies.some(d => !d.ready);
    const dependencyFailure = dependencies.some(d => {
      const parent = index.get(d.id);
      return parent && (["failed", "rejected", "canceled"].includes(parent.status) || parent.managed!.criteria.some(c => c.status === "failed"));
    });
    if (dependencyFailure) reasons.push("前置项失败或取消，不会当作跳过；无关任务仍可继续核对");
    let state: CoordinationRow["state"];
    if (o.status === "canceled") state = "canceled";
    else if (reasons.length) state = "blocked";
    else if (o.status === "completed" && upstreamReady(id)) state = "delivered";
    else if (["failed", "rejected"].includes(o.status) || failed.length || steps.some(s => s.state === "blocked")) state = "failed";
    else if (m.paused) state = "paused";
    else if (waiting) state = "waiting";
    else if (pendingExecution || steps.some(s => s.state === "running") || (!o.plan.length && !!m.agentId)) state = "running";
    else if (steps.length && steps.every(s => s.state === "done")) state = "review";
    else state = "ready";
    const next = participantDiagnosis.signals.includes("repeated") ? "连续失败，停止追加尝试；请本人先核对能区分原因的新事实与实际费用，再决定修订" :
      state === "delivered" ? "打开验收依据，按已授权的最小摘要交接；不自动外发" : state === "canceled" ? "保留历史及实际费用；下游需要改口时另行修订" :
      state === "blocked" ? ((m.recovery && !m.recovery.confirmedAt) || participantDiagnosis.signals.includes("unknown") ? "先打开原轮次，核实进程、产物与账单；不要重发" : "在本单核对冲突或缺失依据；先暂停受影响动作，再修订并重验") :
      state === "failed" ? "核对失败原因，只修正相关问题；修订后重验失败项和依赖项，新增轮次需本人确认" :
      state === "paused" ? "核实在途动作后，由本人决定恢复；恢复不会自动重派" :
      state === "waiting" && m.planApproval ? "等待前置项通过验收并完成对账。只推进已批准的检查，不共享报告。" :
      state === "waiting" ? "先打开未就绪的前置项；验收通过后，再在本单确认最小交付摘要" :
      state === "running" && evidences.some(e => e.workOrderId === o.id && e.awaitingPlanLaunch) ? "已排队，尚未发出。启动前会再次核对范围、费用和有效期。" :
      state === "running" ? "查看执行与平台检查，结束后由本人核对本步；缺回执时不要重发" :
      state === "review" ? "全部步骤已有核对记录，请在验收清单逐项核对产物及版本" :
      m.inputs?.length !== m.dependsOn.length && m.dependsOn.length ? "依赖已就绪，请先在前置交付中逐项确认允许引用的最小摘要" :
      !m.accepted ? "在本单确认接单、范围与依赖；派发仍需单独选择执行器并确认" :
      "打开就绪步骤，核对执行器、权限和费用后确认一次派发";
    const references = m.criteria.filter(c => !(c.evidenceClearedAt || c.evidenceExpiredAt) && (c.turnId || c.checkRunId || c.checkpointCommit || c.checkTree)).map(c => ({
      criterion: c.title, turnId: c.turnId, checkRunId: c.checkRunId, commit: c.checkpointCommit, tree: c.checkTree,
    }));
    return { id, title: o.title, revision: m.revision, state, reasons, next, dependencies, steps, passed, failed, unchecked,
      notApplicable: na.filter(satisfied).map(c => c.title), references,
      diagnosis: taskDiagnosis(o, evidences.find(e => e.workOrderId === id), reasons, state === "delivered") };
  });
  const conflicts: { ids: string[]; text: string }[] = [];
  const scopeKey = (o: WorkOrder) => {
    const s = o.managed!.scope;
    return s.kind === "project" && s.workspaceId ? "workspace:" + s.workspaceId : s.kind === "host" ? "host:" + (s.machineId ?? "local") : null;
  };
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const a = index.get(ids[i]!)!, b = index.get(ids[j]!)!;
    const terminal = (o: WorkOrder) => ["completed", "failed", "rejected", "canceled"].includes(o.status);
    if (!terminal(a) && !terminal(b) && scopeKey(a) && scopeKey(a) === scopeKey(b)) conflicts.push({ ids: [a.id, b.id],
      text: "共享执行范围；涉及同一修改点时先统一接口，再由本人串行确认写入。这里不授予并行许可。" });
  }
  const delivered = rows.filter(r => r.state === "delivered").length;
  const status = delivered === rows.length ? "全部交付，当前依据可复核" : delivered ? "部分交付，其余项目仍需办理" :
    rows.every(r => r.state === "canceled") ? "全部取消" : "尚未全部交付";
  return { complete: true as const, rows, conflicts, delivered, total: rows.length, status };
}

export type CoordinationDiagnosis = {
  workOrderId: string; revision: number;
  signals: ("failed" | "conflict" | "paused" | "unknown" | "stale" | "review" | "handoff" | "environment" | "repeated")[];
  cause: "none" | "check" | "environment" | "execution" | "acceptance" | "source" | "unknown";
  summary: string; facts: string[]; uncertainties: string[]; recheckCriteria: number[];
  criteria: { number: number; title: string; status: string; source?: string; reviewedAt?: string;
    turnId?: string; checkRunId?: string; commit?: string; tree?: string; available: boolean }[];
  comparisons?: { step: number; kind: "execute" | "review"; verdict: "consistent" | "conflict" | "unverified";
    reportStatus?: string; checkStatus?: string; sameArtifact: boolean;
    turnId?: string; checkRunId?: string; commit?: string; startedAt?: string; completedAt?: string }[];
  execution?: { turnId: string; status: string; reportStatus?: string; failureKind?: string;
    checkRunId?: string; checkStatus?: string; commit?: string; tree?: string;
    startedAt?: string; completedAt?: string; checkStartedAt?: string; checkCompletedAt?: string; checkCommit?: string;
    checks: { number: number; status: string; exitCode: number | null }[] };
  actions: { kind: "inspect" | "reconcile" | "revise" | "retest" | "verify" | "handoff" | "resume";
    title: string; reason: string; approval: "owner_review"; criteria: number[] }[];
};

export function diagnosisCauseLabel(cause: CoordinationDiagnosis["cause"]): string {
  return { none: "等待本版核对", check: "平台检查失败", environment: "执行环境或前置条件受阻",
    execution: "执行失败或收尾异常", acceptance: "验收未通过", source: "来源或版本变化", unknown: "原结果未知" }[cause];
}

/** Metadata only, derived on each read. Report bodies, commands, paths and output never leave the source order. */
export function taskDiagnosis(order: WorkOrder, evidence?: CoordinationEvidence, blockers: readonly string[] = [], readyForHandoff = false): CoordinationDiagnosis {
  const m = order.managed;
  if (!m) return { workOrderId: order.id, revision: 0, signals: [], cause: "unknown", summary: "旧版未记录受管验收", facts: [],
    uncertainties: ["缺少当前版本、范围和验收记录"], recheckCriteria: [], criteria: [], actions: [] };
  const signals: CoordinationDiagnosis["signals"] = [];
  const facts: string[] = [], uncertainties = [...blockers];
  const add = (signal: CoordinationDiagnosis["signals"][number]) => { if (!signals.includes(signal)) signals.push(signal); };
  const cleared = m.criteria.some(c => c.evidenceClearedAt || c.evidenceExpiredAt) || !!m.inputs?.some(i => i.summaryClearedAt);
  const t = !cleared && evidence?.workOrderId === order.id && evidence.turn?.workOrderId === order.id &&
    evidence.turn.agentId === m.agentId && !!m.agentId ? evidence.turn : undefined;
  const r = t && evidence?.run && evidence.run.id === t.checkRunId && evidence.run.turnId === t.id &&
    evidence.run.agentId === t.agentId && evidence.run.kind === "check" && m.scope.kind === "project" &&
    evidence.run.workspaceId === m.scope.workspaceId ? evidence.run : undefined;
  if (r?.headCommit && t?.checkpointCommit && r.headCommit !== t.checkpointCommit) {
    add("stale"); uncertainties.push("检查提交与执行检查点不同，必须先核对版本，不能沿用原结果");
  }
  if (!cleared && evidence?.turn && !t) { add("stale"); uncertainties.push("迟到或其他归属的执行记录不作为本版证据，需核对原轮次"); }
  if (!cleared && evidence?.run && !r) { add("stale"); uncertainties.push("检查与本轮或工作区不匹配，未采信其结果"); }
  if (!cleared && m.agentId && !t && !evidence?.turn && (order.status === "completed" || (evidence?.workOrderId === order.id && !evidence.awaitingPlanLaunch))) {
    add("unknown"); uncertainties.push("本版执行记录尚未读到，请先核实原轮次，不能按旧汇总判定交付");
  }
  if (m.paused) { add("paused"); facts.push("本单已暂停，恢复不会自动重派"); }
  if ((m.recovery && !m.recovery.confirmedAt) || t?.finishLost) {
    add("unknown"); uncertainties.push("原执行可能已发生，先核对进程、产物与费用，不自动重发");
  }
  if (m.changedHead || m.blockedBy || cleared) {
    add("stale"); uncertainties.push("产物、交接材料或证据已变化，原批准和旧结论不能放行新动作");
  }
  const checkFailed = !!r && (["failed", "timed_out", "cancelled"].includes(r.status) || r.results.some(c => c.status !== "passed"));
  const comparisons: NonNullable<CoordinationDiagnosis["comparisons"]> = [];
  if (!cleared && evidence?.workOrderId === order.id) for (const entry of (evidence.related ?? []).slice(0, 16)) {
    const stepIndex = order.plan.findIndex(s => s.id === entry.stepId), step = order.plan[stepIndex];
    const other = entry.turn, proof = step?.managed?.proof;
    if (!step?.managed || step.agentIds[0] !== other.agentId || other.workOrderId !== order.id ||
        !coordinationAgentIds(order).includes(other.agentId)) continue;
    const check = entry.run && entry.run.id === other.checkRunId && entry.run.turnId === other.id &&
      entry.run.agentId === other.agentId && entry.run.kind === "check" && m.scope.kind === "project" &&
      entry.run.workspaceId === m.scope.workspaceId ? entry.run : undefined;
    const head = other.checkpointCommit ?? other.checkpointUnchangedHead;
    const mainHead = t?.checkpointCommit ?? t?.checkpointUnchangedHead ?? m.verifiedHead;
    const proofMismatch = !!proof && (proof.revision !== m.revision || proof.turnId !== other.id ||
      proof.checkRunId !== (other.checkRunId ?? undefined) || !!proof.proofHead && proof.proofHead !== head ||
      !!proof.checkpointCommit && proof.checkpointCommit !== other.checkpointCommit || !!proof.checkTree && proof.checkTree !== check?.tree);
    // Earlier writers intentionally produce earlier commits. Their verified proof
    // remains part of the chain; only compare peers assessing the final artifact.
    const laterWriter = order.plan.slice(stepIndex + 1).some(s => s.managed?.kind === "execute");
    if (step.managed.kind === "execute" && laterWriter && step.status === "done" && !proofMismatch && proof?.revision === m.revision &&
        proof.turnId === other.id && proof.checkRunId === (other.checkRunId ?? undefined) && other.status === "completed" &&
        other.report?.status === "done" && !other.finishLost && !other.checkpointError && !other.scope?.outOfScope.length &&
        (!other.checkRunId || check?.status === "passed" && check.results.every(c => c.status === "passed"))) continue;
    const sameArtifact = !!head && !!mainHead && head === mainHead && (!check?.headCommit || check.headCommit === head);
    const unverified = proofMismatch || !other.report ||
      other.finishLost || other.checkpointError || other.status === "running" || !sameArtifact ||
      (other.checkRunId && (!check || check.status === "running"));
    const otherFailed = other.status === "failed" || other.status === "interrupted" || other.report?.status === "failed" ||
      !!other.scope?.outOfScope.length || !!check && (["failed", "timed_out", "cancelled"].includes(check.status) || check.results.some(c => c.status !== "passed"));
    const mainFailed = t?.report?.status === "failed" || t?.status === "failed" || checkFailed;
    const conflict = !unverified && ((t?.report?.status === "done" && (otherFailed || other.report?.status !== "done")) ||
      (other.report?.status === "done" && (mainFailed || !!t?.report && t.report.status !== "done")));
    const verdict = unverified ? "unverified" as const : conflict ? "conflict" as const : "consistent" as const;
    comparisons.push({ step: stepIndex + 1, kind: step.managed.kind, verdict,
      reportStatus: other.report?.status, checkStatus: check?.status, sameArtifact,
      turnId: other.id, checkRunId: check?.id, commit: head,
      startedAt: other.startedAt, completedAt: other.completedAt ?? undefined });
    if (unverified) { add("stale"); uncertainties.push("专业 Agent 记录的版本、原轮次或收尾尚未核实，不能比较不同产物的结论"); }
    if (otherFailed) add("failed");
    if (conflict) { add("conflict"); uncertainties.push("同一产物上多名 Agent 的结论冲突；先查看可区分原因的检查与验收依据，不多数表决或采信最后发言"); }
  }
  if (!cleared && evidence?.workOrderId === order.id) for (const [stepIndex, step] of order.plan.entries()) {
    const agentId = step.agentIds[0];
    if (!agentId || agentId === m.agentId || !coordinationAgentIds(order).includes(agentId) ||
        (evidence.related ?? []).some(e => e.stepId === step.id && e.turn.workOrderId === order.id && e.turn.agentId === agentId)) continue;
    add("stale");
    comparisons.push({ step: stepIndex + 1, kind: step.managed!.kind, verdict: "unverified", sameArtifact: false });
    uncertainties.push("本版专业 Agent 的原轮次未读到，先核实原编号，不沿用旧汇总");
  }
  const failed = m.criteria.some(c => c.status === "failed") || ["failed", "rejected"].includes(order.status) ||
    t?.status === "failed" || t?.status === "interrupted" || t?.report?.status === "failed" || checkFailed || signals.includes("failed");
  if (failed) add("failed");
  if (evidence?.workOrderId === order.id && ["workspace_not_ready", "host_environment", "machine_unavailable", "account_limited", "cost_cap", "work_order_budget"].includes(evidence.queueReason ?? "")) {
    add("environment"); facts.push("平台记录执行前置条件未满足 · " + evidence.queueReason);
    uncertainties.push("先核对原机器、工作区、账号可用性或额度；不把环境受阻当成代码错误，不代改设置");
  }
  if (evidence?.workOrderId === order.id && evidence.previousFailed && failed) {
    add("repeated"); uncertainties.push("连续失败，停止追加尝试；先由本人核对可区分原因的新事实与费用，不自动再试");
  }
  if (t?.report?.status === "done" && checkFailed) {
    add("conflict"); facts.push("Agent 自述完成与关联平台检查冲突，以平台结果为准");
    uncertainties.push("根因尚未定位，先核对同一提交、环境、检查范围与时间，不臆测原因");
  }
  if (t) {
    if (t.status === "completed" && t.report?.status !== "done" && t.report?.status !== "failed" &&
        !t.checkpointError && !t.scope?.outOfScope.length && !checkFailed) {
      add("unknown"); uncertainties.push("本轮汇报仍为部分、受阻或未收到，先核对原结果，不能视为完成");
    }
    facts.push(`本版关联轮次 ${t.id} · ${t.status} · 自述 ${t.report?.status ?? "未收到"}`);
    if (t.failure) facts.push("平台失败分类 · " + t.failure.kind);
    if (t.checkpointError || t.scope?.outOfScope.length) {
      add("failed"); uncertainties.push(t.checkpointError ? "平台检查点未完整收尾，请核对原产物" : "存在超范围改动，请先核对边界");
    }
    // An old passed criterion cannot settle an original turn or its required check.
    // Missing and active records remain unresolved across reconnects; foreign records stay stale.
    if (t.status === "running") {
      if (order.status === "completed") add("unknown");
      uncertainties.push("原执行轮次仍在进行，最终结果尚未确定；等待原回执，不重复派发");
    }
    if (t.checkRunId && !r) {
      if (!evidence?.run) add("unknown");
      uncertainties.push("尚未取得本轮匹配的平台检查，不能判断通过");
    }
    if (r?.status === "running") {
      if (order.status === "completed") add("unknown");
      uncertainties.push("本轮关联平台检查仍在进行，尚无最终结果；等待原检查，不重发");
    }
    if (r) facts.push(`关联平台检查 ${r.id} · ${r.status} · ${r.results.filter(c => c.status === "passed").length}/${r.results.length} 子项通过`);
    if (t.status === "completed" && r?.status !== "running" && !signals.some(s => ["failed", "unknown", "stale", "conflict"].includes(s))) add("review");
  }
  if (readyForHandoff && t?.status !== "running" && r?.status !== "running" && !signals.some(s => ["failed", "conflict", "paused", "unknown", "stale"].includes(s)) && !blockers.length) add("handoff");
  const cause: CoordinationDiagnosis["cause"] = signals.includes("unknown") ? "unknown" : signals.includes("stale") ? "source" :
    signals.includes("environment") ? "environment" : checkFailed ? "check" :
    t && (t.status === "failed" || t.status === "interrupted" || t.checkpointError || t.scope?.outOfScope.length) ? "execution" : failed ? "acceptance" : "none";
  const recheckCriteria = m.criteria.flatMap((c, i) => c.status === "failed" || c.status === "pending" ||
    (c.evidenceClearedAt || c.evidenceExpiredAt) || signals.includes("conflict") || signals.includes("stale") ? [i + 1] : []);
  // A failed execution or incomplete checkpoint can invalidate old passes
  // without identifying a single affected criterion. Never silently reuse them.
  if (!recheckCriteria.length && signals.includes("failed"))
    recheckCriteria.push(...m.criteria.map((_, i) => i + 1));
  const actions: CoordinationDiagnosis["actions"] = [];
  const action = (kind: CoordinationDiagnosis["actions"][number]["kind"], title: string, reason: string, criteria = recheckCriteria) =>
    actions.push({ kind, title, reason, criteria, approval: "owner_review" });
  if (signals.includes("unknown") || signals.includes("stale")) action("reconcile", "核对原轮次与当前版本", "来源或结果未核实；禁止重发或沿用旧批准");
  if (signals.includes("failed") || signals.includes("environment") || signals.includes("conflict")) {
    action("inspect", "查看失败检查与原始依据", "区分执行失败、检查失败和验收失败，先取得能区分原因的事实");
    const reason = stepPlanUnavailable(order);
    if (reason) uncertainties.push(reason === "任务已结束或改派"
      ? "任务已结束或改派，请查看接替任务或另建关联目标，不能原地重验" : reason);
    else if (recheckCriteria.length && !signals.includes("unknown") && !signals.includes("stale") && !signals.includes("repeated"))
      action("retest", "预览最小修订与重验", "保留全部原要求，复验失败、未检查项及受影响依赖。新增轮次仍须确认");
  } else if (signals.includes("review") || recheckCriteria.length) action("verify", "逐项核对本版交付", "执行完成不能代替验收；未检查项仍待验");
  if (m.paused) action("resume", "核对暂停后的接续条件", "先核对在途动作和当前授权；恢复不增加付费许可");
  if (signals.includes("handoff")) action("handoff", "为下游确认最小交接", "只分享本人预览并批准的验收摘要，不复制原始报告", []);
  if (m.blockedBy || m.changedHead) action("revise", "修订受影响要求与来源", "新版本重新核对授权、接单和证据，旧批准不继承");
  return { workOrderId: order.id, revision: m.revision, signals, cause,
    summary: `第 ${m.revision} 版：通过 ${m.criteria.filter(c => c.status === "passed").length}，失败 ${m.criteria.filter(c => c.status === "failed").length}，待验 ${m.criteria.filter(c => c.status === "pending").length}`,
    facts, uncertainties: [...new Set(uncertainties)], recheckCriteria,
    ...(comparisons.length && { comparisons }),
    criteria: m.criteria.map((c, i) => ({ number: i + 1, title: c.title, status: c.status, available: !(c.evidenceClearedAt || c.evidenceExpiredAt),
      ...(!(c.evidenceClearedAt || c.evidenceExpiredAt) && { source: c.source, reviewedAt: c.reviewedAt, turnId: c.turnId,
        checkRunId: c.checkRunId, commit: c.checkpointCommit, tree: c.checkTree }) })),
    ...(t && { execution: { turnId: t.id, status: t.status, reportStatus: t.report?.status, failureKind: t.failure?.kind,
      checkRunId: r?.id, checkStatus: r?.status, commit: t.checkpointCommit ?? undefined, tree: r?.tree ?? undefined,
      startedAt: t.startedAt, completedAt: t.completedAt ?? undefined, checkStartedAt: r?.startedAt ?? undefined,
      checkCompletedAt: r?.completedAt ?? undefined, checkCommit: r?.headCommit,
      checks: r?.results.map((c, i) => ({ number: i + 1, status: c.status, exitCode: c.exitCode })) ?? [] } }), actions };
}

/** This is a draft; applying it still uses original owner revision, dispatch and billing gates. */
export function retestProposal(order: WorkOrder, evidence?: CoordinationEvidence): StepPlanProposal | null {
  const d = taskDiagnosis(order, evidence), m = order.managed;
  if (!m || !d.recheckCriteria.length || !(d.signals.includes("failed") || d.signals.includes("environment")) || d.signals.includes("unknown") || d.signals.includes("stale") || d.signals.includes("repeated")) return null;
  const focus = d.cause === "environment" ? ["核对原环境、执行器前置与可用性", "环境满足后预览同版本复验", "环境恢复的可观察依据；保留原机器、权限和费用边界，不自动重试"] :
    d.cause === "check" ? ["核对失败检查与同版本复现条件", "按检查事实最小修正并重验", "匹配提交、环境与失败检查的复现、最小改动和同版本检查结果"] :
    d.cause === "execution" ? ["核对执行失败及原产物收尾", "确认原进程停止后预览最小修正", "原进程、检查点与外部动作核对结果；执行失败不能当作检查失败"] :
    ["核对原产物、版本与失败范围", "按失败事实最小修正并重验", "同版本失败复现、最小改动和重验结果；环境不具备时保留未检查并说明条件"];
  const p = StepPlanProposal.parse({ reason: "先核对原版本和失败原因；保留原范围、全部验收项及禁止事项。" + d.summary,
    steps: [
      { title: focus[0], kind: "execute", dependsOn: [], criteria: m.criteria.map((_, i) => i + 1),
        expectedEvidence: "本版轮次、检查编号、产物版本及仍有效的验收依据；未核实原因保持未知，不重发" },
      { title: focus[1], kind: "execute", dependsOn: [0], criteria: d.recheckCriteria,
        expectedEvidence: focus[2] },
      ...(m.scope.kind === "project" ? [{ title: "独立只读复核受影响验收", kind: "review", dependsOn: [1],
        criteria: m.criteria.map((_, i) => i + 1), expectedEvidence: "独立复核当前产物、检查版本、失败项及受影响依赖；不扩大范围或授权" }] : []),
    ] });
  return stepPlanProblem(order, p) ? null : p;
}

/** Current platform records are the durable cursor. Reading duties grants no authority. */
export type CoordinationDuty = {
  id: string; workOrderId: string; revision: number; dotId: string; coordinatorId?: string;
  kind: "reconcile" | "diagnose" | "resume" | "wait" | "handoff" | "verify" | "continue";
  state: "actionable" | "waiting"; title: string; reason: string; nextCheck: string;
  sourceIds: string[]; approval: "owner_review";
};

/** Recomputed after reload, revision, evidence purge and upstream transitions.
 * Never persist a stale model summary or copy an upstream report into a duty. */
export function taskDuties(orders: readonly WorkOrder[], evidence?: CoordinationEvidence | readonly CoordinationEvidence[]) {
  const report = taskCoordination(orders, evidence);
  if (!report?.complete) return { complete: false as const, duties: [] as CoordinationDuty[], summary: "任务目录不完整，等待补读" };
  const index = new Map(orders.map(order => [order.id, order]));
  const duties: CoordinationDuty[] = [];
  for (const row of report.rows) {
    const order = index.get(row.id)!, m = order.managed!;
    if (row.state === "delivered" || row.state === "canceled") continue;
    const unavailable = row.dependencies.filter(parent => !parent.ready).map(parent => parent.id);
    const signals = row.diagnosis.signals;
    let kind: CoordinationDuty["kind"], title: string, nextCheck: string;
    if (signals.includes("unknown") || signals.includes("stale")) {
      kind = "reconcile"; title = "核实原轮次、版本与来源";
      nextCheck = "原轮次结果已核实，或本人修订版本并重新确认来源后复查";
    } else if (m.paused) {
      kind = "resume"; title = "核对暂停原因与恢复条件";
      nextCheck = "本人处理暂停或在途结果后复查；不会自动恢复或重发";
    } else if (signals.includes("repeated")) {
      kind = "diagnose"; title = "连续失败，等待本人核对新事实";
      nextCheck = "能区分原因的新依据和费用已由本人核对后复查；不自动追加尝试";
    } else if (signals.includes("environment")) {
      kind = "diagnose"; title = "核对原环境和执行前置";
      nextCheck = "原机器、工作区、账号或额度条件满足后复查；不代改设置或自动再试";
    } else if (signals.includes("failed") || row.state === "failed" || (row.state === "blocked" && !unavailable.length)) {
      kind = "diagnose"; title = "定位卡点并核对最小重验";
      nextCheck = "失败依据、修订或同版本检查发生变化后复查；原因未明时保留待核实";
    } else if (unavailable.length) {
      kind = "wait"; title = "跟进未就绪的前置交付";
      nextCheck = "任一相关前置任务的验收、失败、取消、版本或证据发生变化后复查";
    } else if (!m.planApproval && m.dependsOn.length && m.inputs?.length !== m.dependsOn.length) {
      kind = "handoff"; title = "确认已验收上游的最小交接";
      nextCheck = "本人确认全部最小摘要及来源版本后复查；不会复制原始报告";
    } else if (row.state === "running") {
      kind = "wait"; title = "跟进执行回执与平台检查";
      nextCheck = "原执行轮次或关联检查结束后复查；缺回执时先核实，不重发";
    } else if (row.state === "review" || signals.includes("review")) {
      kind = "verify"; title = "逐项核对本版产物与验收";
      nextCheck = "本人验收、证据清除或产物版本变化后复查";
    } else {
      kind = "continue"; title = "准备本单下一项可核对工作";
      nextCheck = "接单、步骤、授权或派发状态变化后复查；执行器与费用仍需本人确认";
    }
    duties.push({ id: row.id + ":" + row.revision + ":" + kind, workOrderId: row.id, revision: row.revision,
      dotId: order.dotId, coordinatorId: m.coordination?.coordinatorId, kind,
      state: kind === "wait" ? "waiting" : "actionable", title, reason: row.next, nextCheck,
      sourceIds: unavailable.length ? unavailable : kind === "handoff" ? [...m.dependsOn] : [], approval: "owner_review" });
  }
  return { complete: true as const, duties, summary: report.status };
}

/** Durable metadata only. Old requirement text is never copied to a model request. */
export function taskContinuation(order: WorkOrder, evidence?: CoordinationEvidence) {
  const m = order.managed, d = taskDiagnosis(order, evidence);
  return { revision: m?.revision ?? 0, previousVersions: m?.history.map(h => ({ revision: h.revision, changedAt: h.changedAt })) ?? [],
    needsReconciliation: d.signals.some(s => ["unknown", "stale", "conflict"].includes(s)),
    stopAttempts: d.signals.includes("repeated"),
    next: d.signals.includes("repeated") ? "停止追加尝试，请本人提供能区分原因的新事实并核对费用" :
      d.signals.some(s => ["unknown", "stale", "conflict"].includes(s)) ? "核实原轮次、同一产物与当前授权；不重发" :
      m?.paused ? "先核实在途动作，由本人决定恢复" : "按本版步骤和未检查验收逐项核对下一步",
    constraints: "当前要求和禁止事项以本版记录为准。修订前请本人比较旧版约束；未确认解除的限制不得静默丢弃。旧版本正文不自动进入模型上下文。",
    authority: "跨日或重启不增加授权。重新核对当前会话、范围、来源和剩余额度；恢复、改派、重验和新增费用仍由原入口逐次确认。" };
}

/** A local, editable investigation worksheet, never an executable step-plan envelope.
 * No raw report, command, previous requirement body or grant is copied into it. */
export function taskInvestigation(order: WorkOrder, evidence?: CoordinationEvidence) {
  const m = order.managed, d = taskDiagnosis(order, evidence);
  if (!m || m.supersededBy || ["completed", "canceled", "rejected"].includes(order.status) ||
      !d.signals.some(s => ["failed", "environment", "unknown", "stale", "conflict", "repeated"].includes(s))) return null;
  const steps: { question: string; inspect: string; expected: string; releaseWhen: string }[] = [];
  const add = (question: string, inspect: string, expected: string, releaseWhen: string) =>
    steps.push({ question, inspect, expected, releaseWhen });
  if (d.signals.includes("unknown") || d.signals.includes("stale"))
    add("原动作是否已发生，依据是否仍属本版？", "只读核对原轮次、进程、产物、检查归属和费用回执；不再发送相同动作。",
      "原轮次终态、当前产物版本、外部动作及费用是否确定；读不到就记录未知。",
      "本人核实原动作及本版来源；未知结果未消除前保持禁止重发。");
  if (d.cause === "environment")
    add("是执行前置受阻还是产物失败？", "只读查看原机器、工作区、账号限制与额度记录；不改配置或换号。",
      "具体未满足的前置条件，以及恢复条件的当前可观察记录。",
      "本人核对原前置已满足；额度恢复也不等于批准新增费用。");
  else if (d.cause === "check" || d.signals.includes("conflict"))
    add("失败检查是否检验了同一产物？", "只读比较轮次检查点、检查提交、范围、环境和失败子项；区分自述与平台结果。",
      "失败子项编号、版本匹配或差异；列出能区分产物缺陷与检查条件问题的事实。",
      "产物与检查版本匹配且失败范围有依据；否则保留冲突，不把最后发言当结论。");
  else if (d.cause === "execution")
    add("执行失败是否留下未收尾动作？", "只读核对原进程终态、检查点、越界记录及已发生的外部动作。",
      "已结束与未确定的动作清单；执行失败不能直接归因代码缺陷。",
      "本人确认在途动作和产物收尾，才能另行讨论修正。");
  else if (d.signals.includes("failed"))
    add("失败验收对应哪个可证伪的差异？", "只读对照本版原验收与关联产物，分别记录已证实差异和原因假设。",
      "失败或未检查验收项编号、当前依据、最可能改变结论的缺失事实。",
      "本人核对失败范围和新依据，保留未检查项，不先标通过。");
  if (d.signals.includes("repeated"))
    add("与上次失败相比新增了什么可区分原因的事实？", "只读比较连续失败的分类、产物版本、检查条件和已计费用；没有新事实时停止尝试。",
      "相同点、差异、新事实及其排除的解释；无法比较时明确缺失的原轮次。",
      "本人确认有实质新事实并修订任务；仅过了一天、重启或修改本工作表不能解除连续失败拦截。");
  add("是否具备申请下一步的材料？", "保留本版所有原要求、禁止事项和验收；到原任务核对旧版差异、现有许可、剩余额度及未知费用。",
    "拟采用的最小动作、依据编号、仍未知项、影响的原验收项、费用是否已核实；不填入账号或执行命令。",
    "本人在原入口逐项确认修订、来源、派发和费用；工作表及勾选结果不构成批准。");
  const sourceFingerprint = sha256Hex(JSON.stringify([taskSourceFingerprint(order, evidence), order.budget,
    order.executionPolicy, m.changedHead, m.blockedBy, m.history, m.coordination, m.members,
    [evidence?.workOrderId === order.id ? evidence.turn?.spend ?? null : null,
      evidence?.workOrderId === order.id ? evidence.related?.map(e => e.turn.spend) ?? null : null]]));
  const criteria = m.criteria.map((_, i) => i + 1);
  const text = [`本单 ${order.id} · 第 ${m.revision} 版 · 只读调查核对清单（可编辑，未执行）`,
    `原验收项全部保留：${criteria.join("、")}。旧版 ${m.history.length} 个，正文与批准不自动继承。`,
    ...steps.flatMap((step, i) => [`\n${i + 1}. ${step.question}`, `核对方式：${step.inspect}`,
      `应取得的依据：${step.expected}`, `解除条件：${step.releaseWhen}`, "核对结果与依据编号：[待本人填写]"]),
    "\n申请下一步（仅草稿）：", "新事实及排除的原因：[待填写]", "最小动作与受影响原验收项：[待填写]",
    "仍未知的结果、费用与阻塞：[待填写]", "原禁止事项与旧版差异核对：[待填写]",
    "费用及剩余额度核对：[待填写；未知不能视作零费用]", "拟到原任务请求的确认：[待填写]",
    "跨日或重启不增加授权。来源、要求、证据或预算变化后重建清单；不能将本清单直接作为派发或验收依据。"].join("\n");
  return { kind: "opendots.investigation.v1" as const, workOrderId: order.id, revision: m.revision,
    sourceFingerprint, criteria, steps, text, approval: "owner_review" as const };
}

/** Owner-attested facts are review material, never execution or fee authority. */
export const InvestigationFacts = z.strictObject({
  sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  fact: z.string().trim().min(1).max(2000), evidence: z.string().trim().min(1).max(1000),
  action: z.string().trim().min(1).max(2000), unknowns: z.string().trim().min(1).max(1000),
  confirmed: z.literal(true), constraintsReviewed: z.literal(true), costsReviewed: z.literal(true),
});
export type InvestigationFacts = z.infer<typeof InvestigationFacts>;

/** Preserve all original restrictions, criteria/rules and steps. The returned value can only
 * seed an explicit owner revision. Repeated failures still cannot dispatch from this draft. */
export function investigationContinuation(order: WorkOrder, evidence: CoordinationEvidence | undefined, input: unknown) {
  const checked = InvestigationFacts.safeParse(input), worksheet = taskInvestigation(order, evidence), m = order.managed;
  if (!checked.success || !worksheet || !m || checked.data.sourceFingerprint !== worksheet.sourceFingerprint) return null;
  const diagnosis = taskDiagnosis(order, evidence);
  // A text assertion cannot settle an unknown original action or revive stale platform evidence.
  if (diagnosis.signals.some(s => ["unknown", "stale", "conflict"].includes(s)) ||
      (m.recovery && !m.recovery.confirmedAt) || order.plan.some(s => s.status === "in_progress") ||
      m.workflowTurnsUsed || order.executionPolicy.strategy === "workflow") return null;
  const facts = checked.data;
  return { workOrderId: order.id, revision: m.revision, expectedInvestigationFingerprint: worksheet.sourceFingerprint,
    description: order.description + "\n\n本人核对后的最小接续草案（未批准执行或新增费用）\n" +
      `新事实：${facts.fact}\n依据编号及核对结果：${facts.evidence}\n拟申请的最小动作：${facts.action}\n仍未知项：${facts.unknowns}\n` +
      "保留全部原要求、禁止事项、验收规则与原步骤。原连续失败、来源、派发及计费门槛不由本草案解除。\n" +
      "本人已核对原禁止事项、旧版差异和费用；后续恢复、执行和费用仍须在原入口另行确认。",
    criteria: m.criteria.map(c => c.title), criterionRules: m.criteria.map(c => c.rule ?? {}),
    steps: order.plan.map(s => ({ title: s.title, kind: s.managed?.kind ?? "execute" as const,
      dependsOn: s.dependsOn.map(id => order.plan.findIndex(p => p.id === id)) })),
  };
}
