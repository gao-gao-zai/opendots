// SPDX-License-Identifier: GPL-3.0-or-later
import { AGENT_HOLDS_WRITE_LOCK, evidenceCleared, mergeCheckpoints, satisfied, selectChecks, type Merge } from "@opendots/contracts";
import { executionProofCurrent, managedBinding, workspaceOrderProblem } from "./managed-context.ts";
import { sha256Hex } from "./sha256.ts";
import type { Draft } from "./draft.ts";
import type { StateView } from "./state.ts";

export function mergeConfigHash(view: StateView, projectId: string) {
  const p = view.get("projects", projectId);
  const configs = view.find("commandConfigs", { projectId, status: "approved" });
  return sha256Hex(JSON.stringify([p?.rootPath, p?.defaultBranch, p?.machineId, p?.copyIgnoredFiles,
    configs.map(c => [c.id, c.kind, c.commandLine, c.timeoutSec, c.runOn?.beforeMerge])]));
}

// Remember historical writers even if the workspace was later removed. An
// unresolved writer cannot safely be matched to an alternate Git ref yet.
export function managedSources(view: StateView, projectId: string, merge?: Merge) {
  // Never apply even a partial exemption if the current approval has become stale.
  const approval = merge?.approval && merge.projectId === projectId && !mergeProblem(view, merge) ? merge.approval : undefined;
  const names = new Set<string>(), checkpoints = new Set<string>();
  let unresolved = false;
  for (const ws of view.find("workspaces", { projectId })) {
    for (const agent of view.find("agents", { workspaceId: ws.id })) {
      if (agent.preset === "read_only" || !agent.workOrderId) continue;
      const managed = view.get("workOrders", agent.workOrderId)?.managed;
      if (!managed) continue;
      const turns = view.find("agentTurns", { agentId: agent.id });
      if (!turns.length && (agent.status === "archived" || agent.status === "stopped")) continue;
      if (ws.branch) names.add(ws.branch.toLowerCase());
      if (!turns.length || AGENT_HOLDS_WRITE_LOCK.includes(agent.status)) unresolved = true;
      for (const turn of turns) {
        // Exempt only this exact reviewed turn. A different order, revision
        // or agent must remain protected even if it recorded the same SHA.
        if (approval && merge?.workOrderId === agent.workOrderId && approval.workspaceId === ws.id &&
            turn.workOrderId === agent.workOrderId && approval.checkpoints?.some(p =>
              p.agentId === agent.id && p.turnId === turn.id && p.checkpointCommit === turn.checkpointCommit)) continue;
        if (turn.finishLost && turn.checkpointError) unresolved = true;
        if (turn.checkpointCommit) checkpoints.add(turn.checkpointCommit);
        else if (turn.checkpointError || ((turn.finishLost || turn.status !== "completed") && !turn.checkpointUnchangedHead)) unresolved = true;
      }
    }
  }
  return { names, checkpoints: [...checkpoints], unresolved };
}

export function protectedBranch(view: StateView, projectId: string, source: string, target: string) {
  const { names, checkpoints, unresolved } = managedSources(view, projectId);
  if (unresolved) return true;
  if (!names.size && !checkpoints.length) return false;
  return [source, target].some(name => names.has(name.toLowerCase()) ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(name) || /^(refs\/|HEAD$|[0-9a-f]{4,64}$)/i.test(name));
}

export function revokeMerges(d: Draft, workOrderId: string, mergeId?: string) {
  let changed = false;
  for (const m of d.find("merges", { workOrderId, status: ["queued", "preparing", "checking", "applying"] })) {
    if (!m.approval || m.revokedAt || (mergeId && m.id !== mergeId)) continue;
    let uncertain = false;
    for (const e of d.effects({ type: ["merge.prepare", "merge.check", "merge.apply"] })) {
      if (!("mergeId" in e.body.payload) || e.body.payload.mergeId !== m.id) continue;
      if (e.body.type === "merge.apply" && (e.status === "running" || e.attemptCount > 0)) uncertain = true;
      else d.cancelEffect(e);
    }
    if (m.status === "checking" && m.checkRunId) d.update("checkRuns", m.checkRunId, { status: "cancelled", completedAt: d.now, tree: null });
    d.update("merges", m.id, { revokedAt: d.now, updatedAt: d.now, status: uncertain ? "applying" : "blocked",
      message: uncertain ? "已撤销批准，应用可能已发出，仅核对回执，不重复写入" : "已撤销批准，未应用合并" });
    changed = true;
  }
  // A goal-wide stop also invalidates confirmations opened before any merge was queued.
  const order = d.get("workOrders", workOrderId);
  const managed = order?.managed;
  if (managed && (changed || (!mergeId && managed.allowMerge && order?.status === "completed" &&
      !d.count("merges", { workOrderId, status: "merged" })))) {
    d.update("workOrders", workOrderId, { managed: { ...managed, mergeVersion: (managed.mergeVersion ?? 0) + 1 }, updatedAt: d.now });
    return true;
  }
  return changed;
}

/** Git revision expressions and fallback refs have no reliable workspace owner.
 * When an order owns a worktree, require exact local branches throughout this project. */
export function orderRefScope(view: StateView, projectId: string, workOrderId: string | null, refs: readonly string[]) {
  const owned = view.find("workspaces", { projectId }).filter(ws => ws.workOrderId);
  if (!owned.length && !workOrderId) return { exact: false, problem: null };
  if (refs.some(ref => !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(ref) || /^(refs\/|HEAD$|[0-9a-f]{40,64}$)/i.test(ref)))
    return { exact: true, problem: "存在任务专属工作区，请指定本地分支短名" };
  const names = new Set(refs.map(ref => ref.toLowerCase()));
  const dotId = workOrderId ? view.get("workOrders", workOrderId)?.dotId ?? null : null;
  for (const ws of owned) {
    if (!ws.branch || !names.has(ws.branch.toLowerCase())) continue;
    const problem = workspaceOrderProblem(view, ws.id, workOrderId, dotId);
    if (problem) return { exact: true, problem };
  }
  return { exact: true, problem: null };
}

/** Recheck both refs at submission, dequeue and actual execution. */
export function branchOrderProblem(view: StateView, merge: Pick<Merge, "dotId" | "projectId" | "workOrderId" | "sourceBranch" | "targetBranch">) {
  if (merge.workOrderId !== null) {
    const order = view.get("workOrders", merge.workOrderId);
    if (!order || order.dotId !== merge.dotId || order.status === "rejected" || order.status === "canceled")
      return "合并任务单不存在、已停止或负责人不符";
  }
  return orderRefScope(view, merge.projectId, merge.workOrderId, [merge.sourceBranch, merge.targetBranch]).problem;
}

export function mergeProblem(view: StateView, merge: Merge): string | null {
  const mismatch = branchOrderProblem(view, merge);
  if (mismatch) return mismatch;
  const proof = merge.approval;
  const order = merge.workOrderId ? view.get("workOrders", merge.workOrderId) : null;
  const m = order?.managed;
  if (!proof) return m || protectedBranch(view, merge.projectId, merge.sourceBranch, merge.targetBranch)
    ? "受管工作区只能从任务详情单独批准合并" : null;
  if (merge.revokedAt) return "合并批准已撤销";
  if (m && evidenceCleared(m, id => view.get("workOrders", id)?.managed)) return "验收证据已清除，当前无法复核，不能合并";
  if (!m || !order || !m.allowMerge || m.blockedBy || m.paused || m.supersededBy || m.changedHead ||
      m.revision !== proof.revision || proof.mergeVersion !== (m.mergeVersion ?? 0) ||
      order.status !== "completed" || m.scope.kind !== "project" || m.scope.projectId !== merge.projectId ||
      m.scope.workspaceId !== proof.workspaceId || merge.checkSkip || view.platformState("paused"))
    return "合并范围、任务版本或验收状态已变化";
  const dot = view.get("dots", order.dotId);
  const ws = view.get("workspaces", proof.workspaceId);
  const project = view.get("projects", merge.projectId);
  if (!project?.isGitRepo || project.machineId !== null || project.defaultBranch !== merge.targetBranch ||
      !ws || ws.status !== "ready" || ws.kind === "merge_temp" || ws.workOrderId || ws.machineId !== null ||
      ws.projectId !== project.id || !ws.branch || ws.branch !== merge.sourceBranch || ws.branch === merge.targetBranch ||
      [ws.branch, merge.targetBranch].some(b => !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(b) || b.startsWith("refs/")))
    return "只允许从本机固定工作区合并到同项目的默认分支";
  if (!dot || dot.id !== merge.dotId || dot.status === "paused" || dot.permissionCeiling === "read_only" ||
      !m.executionSessionId || managedBinding(view, dot, { workOrderId: order.id, revision: proof.revision })?.sessionId !== m.executionSessionId ||
      m.originPermits?.some(key => !view.permitCurrent?.(key, dot.id))) return "原执行授权已失效";
  const writer = m.artifactAgentId ?? m.agentId;
  const agent = writer ? view.get("agents", writer) : null;
  if (!agent || agent.workOrderId !== order.id || agent.workspaceId !== ws.id || agent.dotId !== dot.id ||
      agent.preset !== "workspace_write" || !m.criteria.length || m.criteria.some(c =>
        !satisfied(c) || (c.status === "na" && !c.evidence?.trim()) || c.checkpointCommit !== proof.sourceCommit ||
        c.turnId !== m.criteria[0]?.turnId || !executionProofCurrent(view, order.id, agent, c)))
    return "来源提交与本版验收证据不一致";
  for (const step of order.plan) {
    const recorded = step.managed?.proof;
    const owner = step.agentIds[0] && view.get("agents", step.agentIds[0]);
    if (step.status !== "done" || step.agentIds.length !== 1 || !owner || owner.workspaceId !== ws.id || owner.dotId !== dot.id ||
        !recorded || recorded.revision !== proof.revision || recorded.writer !== (owner.preset === "workspace_write") ||
        (recorded.writer && step.managed?.kind !== "execute") || !executionProofCurrent(view, order.id, owner, recorded))
      return "本版步骤的执行或检查依据已变化，请重新核对";
  }
  const expected = mergeCheckpoints(order.plan, m);
  if (!expected.some(p => p.agentId === agent.id && p.turnId === m.criteria[0]?.turnId && p.checkpointCommit === proof.sourceCommit) ||
      expected.length !== proof.checkpoints?.length || expected.some((p, index) => {
        const approved = proof.checkpoints?.[index];
        return !approved || p.agentId !== approved.agentId || p.turnId !== approved.turnId || p.checkpointCommit !== approved.checkpointCommit;
      })) return "请逐项核对并批准本版的全部写入提交";
  if (view.find("agents", { workspaceId: ws.id, status: [...AGENT_HOLDS_WRITE_LOCK] }).some(a => a.preset !== "read_only"))
    return "来源工作区仍有写入任务";
  const checks = selectChecks(view.find("commandConfigs", { projectId: project.id, kind: "check", status: "approved" }), { when: "before_merge" });
  if (!checks.length || mergeConfigHash(view, project.id) !== proof.configHash)
    return "请配置合并前检查，配置变更后需重新确认";
  if (merge.status === "checking" || merge.status === "applying") {
    if (merge.oldTarget !== proof.targetCommit || !merge.tree || !merge.mergeCommit || merge.checkedOutAt)
      return "目标分支已变化或已被签出";
  }
  if (merge.status === "applying") {
    const run = merge.checkRunId ? view.get("checkRuns", merge.checkRunId) : null;
    if (!run || run.mergeId !== merge.id || run.kind !== "merge_check" || run.status !== "passed" ||
        run.tree !== merge.tree || !run.completedAt || run.results.some(r => r.status !== "passed") ||
        checks.some(c => !run.results.some(r => r.commandConfigId === c.id))) return "当前合并树尚未通过全部检查";
  }
  return null;
}
