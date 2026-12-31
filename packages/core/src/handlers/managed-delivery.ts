// SPDX-License-Identifier: GPL-3.0-or-later
import { revokeSummaryAccess } from "./delivery-summary.ts";
import type { CommandOf, ManagedOrder, WorkOrder } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { revokeMerges } from "../managed-merge.ts";
import { executionHead, managedBinding } from "../managed-context.ts";
import { must, reject } from "./helpers.ts";
import { archiveWorkOrderAgents, stopRevokedExecutions } from "./lifecycle.ts";

type Control = CommandOf<"work_order.control">["payload"];
type Acceptance = NonNullable<ManagedOrder["accepted"]>;

function binding(d: Draft, wo: WorkOrder, revision: number) {
  const owner = must(d, "dots", wo.dotId, "负责人");
  const current = managedBinding(d, owner, { workOrderId: wo.id, revision });
  if (!current) reject("forbidden", "当前授权、资源或引用版本已变化，请核对后修订");
  return current;
}

/** The owner may confirm in advance. A direct dispatch or manual review must pass the same checks. */
export function acceptance(d: Draft, wo: WorkOrder, m: ManagedOrder, via: Acceptance["via"]): Acceptance {
  const { dotId, scopeId, generation } = binding(d, wo, m.revision);
  const dependencies = m.dependsOn.map(workOrderId => {
    const parent = must(d, "workOrders", workOrderId, "前置项").managed!;
    return { workOrderId, revision: parent.revision, criterionIds: parent.criteria.map(c => c.id) };
  });
  const old = m.accepted;
  if (!old) return { dotId, scopeId, generation, revision: m.revision, at: d.now, via, dependencies };
  if (via === "confirm") reject("conflict", "本版已接单");
  if (old.dotId !== wo.dotId || old.revision !== m.revision || old.scopeId !== scopeId || old.generation !== generation ||
      JSON.stringify(dependencies) !== JSON.stringify(old.dependencies))
    reject("conflict", "接单时的授权或前置交付已改变，请修订后重新接单");
  return old;
}

export function rememberVersion(wo: WorkOrder, m: ManagedOrder, changedAt: string, reason: string) {
  // Historical receipts deliberately omit shared text and session credentials.
  const inputs = m.inputs?.map(({ summary: _text, sourceSessionId: _session, scopeId: _scope, generation: _gen, ...ref }) => ref);
  return [...m.history, { revision: m.revision, description: wo.description, criteria: m.criteria, accepted: m.accepted,
    inputs, agentId: m.agentId, changedAt, reason,
    ...(wo.plan.length && { steps: wo.plan.map(({ title, agentIds, managed }) => ({ title, agentIds, managed })) }) }];
}

/** A failed named platform check is authoritative even before the owner opens the order. */
export function recordFailedChecks(d: Draft, checkRunId: string) {
  const run = d.get("checkRuns", checkRunId);
  const turn = run?.turnId ? d.get("agentTurns", run.turnId) : null;
  const order = turn?.workOrderId ? d.get("workOrders", turn.workOrderId) : null;
  const m = order?.managed;
  if (!run || !turn || !order || !m || run.kind !== "check" || run.agentId !== m.agentId ||
      turn.agentId !== m.agentId || turn.checkRunId !== run.id || m.accepted?.revision !== m.revision ||
      m.scope.kind !== "project" || m.scope.workspaceId !== run.workspaceId || order.status !== "working") return;
  const repair = m.repair;
  const agent = repair && d.get("agents", turn.agentId);
  const verified = agent && repair?.state === "used" && repair.revision === m.revision && repair.retryTurn === turn.id &&
    run.status === "passed" && !!run.tree && !!run.headCommit && run.headCommit === executionHead(agent, turn)
    && run.results.length === 1 && run.results[0]?.commandConfigId === repair.checkId &&
    run.results[0].status === "passed" && run.results[0].exitCode === 0 &&
    d.get("commandConfigs", repair.checkId)?.updatedAt === repair.checkVersion;
  const criteria = m.criteria.map((c): typeof c => {
    const name = c.rule?.checkName;
    if (verified && c.status === "failed" && c.source === "check" && !c.evidenceClearedAt && !c.evidenceExpiredAt &&
        c.checkRunId === repair.failedCheck && c.turnId === repair.failedTurn && name === run.results[0]?.name)
      return { id: c.id, title: c.title, rule: c.rule, status: "pending" };
    if (!name || c.status !== "pending") return c;
    const failure = run.results.find(r => r.name === name && (r.status === "failed" || r.status === "timed_out"));
    return failure ? { ...c, status: "failed", source: "check", turnId: turn.id, checkRunId: run.id,
      reviewedAt: d.now, evidence: name + (failure.status === "timed_out" ? " 超时" : " 未通过") +
        (failure.exitCode !== null ? " · 退出码 " + failure.exitCode : "") } : c;
  });
  if (criteria.some((c, i) => c !== m.criteria[i]))
    d.update("workOrders", order.id, { managed: { ...m, criteria }, updatedAt: d.now });
}

export function shareInput(d: Draft, wo: WorkOrder, m: ManagedOrder, p: Extract<Control, { action: "share" }>) {
  if (m.agentId || m.accepted || m.criteria.some(c => c.status !== "pending")) reject("conflict", "接单后请先修订再更换材料");
  if (m.history.length >= 50) reject("invalid_state", "修订过多，请新建任务");
  if (!m.dependsOn.includes(p.source.workOrderId) || !p.confirmed) reject("forbidden", "只能确认共享直接前置项的摘要");
  const inputs = m.inputs ?? [];
  if (inputs.some(i => i.workOrderId === p.source.workOrderId)) reject("conflict", "该前置项已有摘要，请先撤销");
  const upstream = must(d, "workOrders", p.source.workOrderId, "前置项");
  const source = upstream.managed!;
  const proof = source.criteria.find(c => c.id === p.source.criterionId && c.status === "passed");
  if (!proof || source.changedHead || source.revision !== p.source.revision) reject("conflict", "来源验收项已变化");
  const { scopeId, generation } = binding(d, wo, m.revision);
  const sourceSession = binding(d, upstream, source.revision);
  if (source.accepted && (source.accepted.generation !== sourceSession.generation || source.accepted.scopeId !== sourceSession.scopeId))
    reject("forbidden", "前置项的验收授权已变化");
  const revision = m.revision + 1;
  const input = { ...p.source, summary: p.summary, sharedAt: d.now, sourceSessionId: sourceSession.sessionId,
    scopeId, generation, turnId: proof.turnId, checkRunId: proof.checkRunId, checkTree: proof.checkTree,
    checkpointCommit: proof.checkpointCommit, proofHead: proof.proofHead };
  d.update("workOrders", wo.id, { managed: { ...m, revision, inputs: [...inputs, input],
    history: rememberVersion(wo, m, d.now, "确认共享材料"), criteria: resetCriteria(m, revision) } });
  binding(d, wo, revision); // Recheck the newly attached proof against the actual turn and check run.
  d.result = { workOrderId: wo.id, revision };
}

function resetCriteria(m: ManagedOrder, revision: number) {
  return m.criteria.map((c, i) => ({ title: c.title, rule: c.rule, id: `r${revision}-c${i + 1}`, status: "pending" as const }));
}

/** Revocation cannot wait for a running executor. Stop it, rotate the session, retain the old proof for audit. */
export function revokeInput(d: Draft, p: Extract<Control, { action: "revoke" }>) {
  const target = must(d, "workOrders", p.workOrderId, "任务单");
  const m = target.managed;
  if (!m || m.supersededBy || m.revision !== p.revision || !m.members?.includes(target.id) ||
    !m.inputs?.some(i => i.workOrderId === p.source.workOrderId && i.revision === p.source.revision && i.criterionId === p.source.criterionId))
    reject("conflict", "共享版本已变化，请刷新");
  const reason = `已撤销前置项 ${p.source.workOrderId} 第 ${p.source.revision} 版的共享，受影响项需修订并重新验收`;
  d.result = { workOrderId: target.id, affected: invalidate(d, target, m, reason) };
}

/** A permission change invalidates both sides of a previously authorized handoff. */
export function revokeDeliveryAccess(d: Draft, dotId: string) {
  revokeSummaryAccess(d, dotId);
  stopRevokedExecutions(d, dotId);
  const invalidated = new Set<string>();
  const candidates = new Set<string>();
  for (const order of d.find("workOrders", { dotId, "managed.revision": { gte: 1 } })) {
    for (const key of order.managed?.members ?? []) candidates.add(key);
  }
  for (const key of candidates) {
    const order = d.get("workOrders", key);
    const m = order?.managed;
    if (!order || !m?.inputs?.length || m.supersededBy) continue;
    if (order.dotId === dotId || m.inputs.some(i => d.get("workOrders", i.workOrderId)?.dotId === dotId))
      invalidate(d, order, m, "共享双方的授权已变化，受影响项需修订并重新验收", invalidated);
  }
}

/** Only act on HEADs actually observed by the platform, never on a timestamp or a branch name. */
export function observeDeliveryHead(d: Draft, workspaceId: string, head: string) {
  const invalidated = new Set<string>();
  for (const agent of d.find("agents", { workspaceId })) {
    if (!agent.workOrderId) continue;
    const source = d.get("workOrders", agent.workOrderId);
    const m = source?.managed;
    if (!source || (source.status !== "completed" && source.status !== "working") || !m || m.agentId !== agent.id ||
        m.supersededBy || m.changedHead || m.scope.kind !== "project" || m.scope.workspaceId !== workspaceId) continue;
    // A different session can observe a newer HEAD between the checkpoint and
    // owner's first review. At that point no criterion contains the proof yet.
    const last = d.find("agentTurns", { agentId: agent.id }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
    const artifact = agent.preset === "read_only" && m.artifactAgentId && d.get("agents", m.artifactAgentId);
    const writerHead = artifact && executionHead(artifact,
      d.find("agentTurns", { agentId: artifact.id }, { orderBy: "ordinal", desc: true, limit: 1 })[0]);
    // Keep the preceding step pinned while the next agent is queued or starting.
    // Only the current writer's own checkpoint can advance that binding.
    const advancing = agent.preset === "workspace_write" && last?.checkpointCommit &&
      (!m.verifiedHead || agent.startCommit === m.verifiedHead) &&
      source.plan.some(s => s.status === "in_progress" && s.agentIds[0] === agent.id);
    const expected = [executionHead(agent, last), writerHead, !advancing && m.verifiedHead,
      agent.preset === "read_only" && agent.startCommit, ...m.criteria.map(c => c.proofHead ?? c.checkpointCommit)];
    if (!expected.some(value => value && value !== head)) continue;
    d.update("workOrders", source.id, { managed: { ...m, changedHead: head } });
    if (source.status !== "completed") continue;
    revokeMerges(d, source.id);
    for (const id of m.members ?? []) {
      const order = d.get("workOrders", id);
      const current = order?.managed;
      if (!order || !current || current.supersededBy || current.goalId !== m.goalId ||
          !current.dependsOn.includes(source.id) || current.blockedBy ||
          !(current.accepted || current.agentId || current.inputs?.length)) continue;
      invalidate(d, order, current, `前置项 ${source.id} 第 ${m.revision} 版的工作区提交已变化，请重新核对交付材料`, invalidated);
    }
  }
}

/** Invalidate every consumer even if it has no shared text yet. Same transaction as source loss. */
export function invalidateSourceEvidence(d: Draft, sourceId: string, reason: string): string[] {
  const source = must(d, "workOrders", sourceId, "来源任务单"), m = source.managed;
  if (!m) return [];
  const affected = new Set<string>();
  for (const id of m.members ?? []) {
    if (affected.has(id) || id === sourceId) continue;
    const order = d.get("workOrders", id), current = order?.managed;
    if (order && current && !current.supersededBy && current.goalId === m.goalId && current.dependsOn.includes(sourceId))
      invalidate(d, order, current, reason, affected);
  }
  return [...affected];
}

function invalidate(d: Draft, target: WorkOrder, m: ManagedOrder, reason: string, invalidated = new Set<string>()) {
  const members = (m.members ?? [target.id]).map(key => must(d, "workOrders", key, "关联任务单"));
  if (members.some(o => o.managed?.goalId !== m.goalId || o.managed.supersededBy)) reject("conflict", "目标成员已变化");
  const affected = new Set([target.id]);
  for (const parent of affected) {
    for (const order of members) if (order.managed!.dependsOn.includes(parent)) affected.add(order.id);
  }
  for (const wo of members) {
    // A single change can reach a shared descendant by several branches.
    // Revoke and advance each version once, including during access and HEAD changes.
    if (!affected.has(wo.id) || invalidated.has(wo.id)) continue;
    invalidated.add(wo.id);
    revokeMerges(d, wo.id);
    const prev = must(d, "workOrders", wo.id, "关联任务单").managed!;
    const revision = prev.revision + 1;
    const closed = ["failed", "rejected", "canceled"].includes(wo.status);
    if (prev.agentId && !closed) archiveWorkOrderAgents(d, wo.id, { reason, silentImmediateStop: true });
    d.update("workOrders", wo.id, {
      ...(!closed && { status: "working" as const, result: null, progress: null, closedAt: null, acceptedAt: null }),
      managed: { ...prev, revision, paused: true, blockedBy: reason, accepted: undefined, inputs: [],
        history: rememberVersion(wo, prev, d.now, reason), criteria: resetCriteria(prev, revision),
        deliverySummary: undefined, deliverySummaryVersion: (prev.deliverySummaryVersion ?? 0) + 1 },
    });
  }
  return [...affected];
}
