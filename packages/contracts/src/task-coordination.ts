// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { evidenceCleared, ManagedStep, satisfied } from "./goals.ts";
import type { AgentTurn, CheckRun, WorkOrder } from "./entities.ts";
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
  proposal: StepPlanProposal,
});
export type StepPlanDraft = z.infer<typeof StepPlanDraft>;

export function stepPlanProblem(order: WorkOrder, proposal: StepPlanProposal): string | null {
  const m = order.managed;
  if (!m || m.supersededBy || ["completed", "failed", "rejected", "canceled"].includes(order.status)) return "任务已结束或改派";
  if (m.changedHead || m.blockedBy) return "任务产物或前置材料已变化，请先核对并修订";
  if (m.recovery && !m.recovery.confirmedAt) return "请先核实原执行轮次，不要重发";
  if (order.plan.some(s => s.status === "in_progress")) return "请先停止并核实正在执行的步骤";
  if (m.workflowTurnsUsed || order.executionPolicy.strategy === "workflow") return "专用分工必须沿用专用审批，不能改为通用步骤";
  if (m.scope.kind === "materials" || (m.scope.kind === "project" && !m.scope.workspaceId)) return "执行步骤需要固定工作区或电脑";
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

export type CoordinationEvidence = { workOrderId: string; turn?: AgentTurn; run?: CheckRun };
export type CoordinationStep = { id: string; title: string; state: "done" | "ready" | "waiting" | "running" | "blocked"; reason: string };
export type CoordinationRow = {
  id: string; title: string; revision: number;
  state: "delivered" | "canceled" | "failed" | "blocked" | "waiting" | "paused" | "ready" | "running" | "review";
  reasons: string[]; next: string; dependencies: { id: string; title: string; ready: boolean }[];
  steps: CoordinationStep[]; passed: string[]; failed: string[]; unchecked: string[]; notApplicable: string[];
  references: { criterion: string; turnId?: string; checkRunId?: string; commit?: string; tree?: string }[];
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
  const hasRecordedEvidence = (c: NonNullable<WorkOrder["managed"]>["criteria"][number]) => c.status !== "passed" ||
    !!(c.source && c.reviewedAt && (c.source === "check" ? c.checkRunId : c.evidence?.trim()));
  const inputProblem = (o: WorkOrder): boolean => (o.managed!.inputs ?? []).some(input => {
    const source = index.get(input.workOrderId)?.managed;
    const criterion = source?.criteria.find(c => c.id === input.criterionId);
    return !o.managed!.dependsOn.includes(input.workOrderId) || !source || source.revision !== input.revision ||
      !criterion || !satisfied(criterion) || criterion.evidenceClearedAt || input.summaryClearedAt ||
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
      !platformConflict(o) && !inputProblem(o) && new Set(m.dependsOn).size === m.dependsOn.length &&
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
    if (evidenceCleared(m, lookup)) reasons.push("本单或前置证据已清除，当前无法复核");
    if (na.some(c => !satisfied(c))) reasons.push("不适用项缺少适用条件或本人核对记录");
    if (!m.criteria.every(hasRecordedEvidence)) reasons.push("通过记录缺少来源、核对时间或依据；旧版未记录不能当作当前可复核成果");
    if (o.status === "completed" && (!m.criteria.length || !m.criteria.every(satisfied))) reasons.push("结束状态与验收记录冲突，不能计入交付");
    if (platformConflict(o))
      reasons.push("Agent 自述完成与关联平台检查不通过冲突，以平台结果为准；先核对同一版本、环境和时间，再作最小复查");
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
    else if (steps.some(s => s.state === "running") || (!o.plan.length && !!m.agentId)) state = "running";
    else if (steps.length && steps.every(s => s.state === "done")) state = "review";
    else state = "ready";
    const next = state === "delivered" ? "打开验收依据，按已授权的最小摘要交接；不自动外发" : state === "canceled" ? "保留历史及实际费用；下游需要改口时另行修订" :
      state === "blocked" ? (m.recovery && !m.recovery.confirmedAt ? "先打开原轮次，核实进程、产物与账单；不要重发" : "在本单核对冲突或缺失依据；先暂停受影响动作，再修订并重验") :
      state === "failed" ? "核对失败原因，只修正相关问题；修订后重验失败项和依赖项，新增轮次需本人确认" :
      state === "paused" ? "核实在途动作后，由本人决定恢复；恢复不会自动重派" :
      state === "waiting" ? "先打开未就绪的前置项；验收通过后，再在本单确认最小交付摘要" :
      state === "running" ? "查看执行与平台检查，结束后由本人核对本步；缺回执时不要重发" :
      state === "review" ? "全部步骤已有核对记录，请在验收清单逐项核对产物及版本" :
      m.inputs?.length !== m.dependsOn.length && m.dependsOn.length ? "依赖已就绪，请先在前置交付中逐项确认允许引用的最小摘要" :
      !m.accepted ? "在本单确认接单、范围与依赖；派发仍需单独选择执行器并确认" :
      "打开就绪步骤，核对执行器、权限和费用后确认一次派发";
    const references = m.criteria.filter(c => !c.evidenceClearedAt && (c.turnId || c.checkRunId || c.checkpointCommit || c.checkTree)).map(c => ({
      criterion: c.title, turnId: c.turnId, checkRunId: c.checkRunId, commit: c.checkpointCommit, tree: c.checkTree,
    }));
    return { id, title: o.title, revision: m.revision, state, reasons, next, dependencies, steps, passed, failed, unchecked,
      notApplicable: na.filter(satisfied).map(c => c.title), references };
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
