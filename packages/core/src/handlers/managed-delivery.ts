// SPDX-License-Identifier: GPL-3.0-or-later
import type { CommandOf, ManagedOrder, WorkOrder } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { revokeMerges } from "../managed-merge.ts";
import { managedBinding } from "../managed-context.ts";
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
    inputs, agentId: m.agentId, changedAt, reason }];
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
    checkpointCommit: proof.checkpointCommit };
  d.update("workOrders", wo.id, { managed: { ...m, revision, inputs: [...inputs, input],
    history: rememberVersion(wo, m, d.now, "确认共享材料"), criteria: resetCriteria(m, revision) } });
  binding(d, wo, revision); // Recheck the newly attached proof against the actual turn and check run.
  d.result = { workOrderId: wo.id, revision };
}

function resetCriteria(m: ManagedOrder, revision: number) {
  return m.criteria.map((c, i) => ({ title: c.title, id: `r${revision}-c${i + 1}`, status: "pending" as const }));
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
  stopRevokedExecutions(d, dotId);
  const candidates = new Set<string>();
  for (const order of d.find("workOrders", { dotId, "managed.revision": { gte: 1 } })) {
    for (const key of order.managed?.members ?? []) candidates.add(key);
  }
  for (const key of candidates) {
    const order = d.get("workOrders", key);
    const m = order?.managed;
    if (!order || !m?.inputs?.length || m.supersededBy) continue;
    if (order.dotId === dotId || m.inputs.some(i => d.get("workOrders", i.workOrderId)?.dotId === dotId))
      invalidate(d, order, m, "共享双方的授权已变化，受影响项需修订并重新验收");
  }
}

/** Only act on HEADs actually observed by the platform, never on a timestamp or a branch name. */
export function observeDeliveryHead(d: Draft, workspaceId: string, head: string) {
  for (const agent of d.find("agents", { workspaceId })) {
    if (!agent.workOrderId) continue;
    const source = d.get("workOrders", agent.workOrderId);
    const m = source?.managed;
    if (!source || (source.status !== "completed" && source.status !== "working") || !m || m.agentId !== agent.id ||
        m.supersededBy || m.changedHead || m.scope.kind !== "project" || m.scope.workspaceId !== workspaceId) continue;
    // A different session can observe a newer HEAD between the checkpoint and
    // owner's first review. At that point no criterion contains the proof yet.
    const last = d.find("agentTurns", { agentId: agent.id }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
    if (!(last?.checkpointCommit && last.checkpointCommit !== head) &&
        !m.criteria.some(c => c.checkpointCommit && c.checkpointCommit !== head)) continue;
    d.update("workOrders", source.id, { managed: { ...m, changedHead: head } });
    if (source.status !== "completed") continue;
    revokeMerges(d, source.id);
    for (const id of m.members ?? []) {
      const order = d.get("workOrders", id);
      const current = order?.managed;
      if (!order || !current || current.supersededBy || current.goalId !== m.goalId ||
          !current.inputs?.some(i => i.workOrderId === source.id && i.revision === m.revision)) continue;
      invalidate(d, order, current, `前置项 ${source.id} 第 ${m.revision} 版的工作区提交已变化，请重新核对交付材料`);
    }
  }
}

function invalidate(d: Draft, target: WorkOrder, m: ManagedOrder, reason: string) {
  const members = (m.members ?? [target.id]).map(key => must(d, "workOrders", key, "关联任务单"));
  if (members.some(o => o.managed?.goalId !== m.goalId || o.managed.supersededBy)) reject("conflict", "目标成员已变化");
  const affected = new Set([target.id]);
  for (const parent of affected) {
    for (const order of members) if (order.managed!.dependsOn.includes(parent)) affected.add(order.id);
  }
  for (const wo of members) {
    if (!affected.has(wo.id)) continue;
    revokeMerges(d, wo.id);
    const prev = must(d, "workOrders", wo.id, "关联任务单").managed!;
    const revision = prev.revision + 1;
    const closed = ["failed", "rejected", "canceled"].includes(wo.status);
    if (prev.agentId && !closed) archiveWorkOrderAgents(d, wo.id, { reason, silentImmediateStop: true });
    d.update("workOrders", wo.id, {
      ...(!closed && { status: "working" as const, result: null, progress: null, closedAt: null, acceptedAt: null }),
      managed: { ...prev, revision, paused: true, blockedBy: reason, accepted: undefined, inputs: [],
        history: rememberVersion(wo, prev, d.now, reason), criteria: resetCriteria(prev, revision) },
    });
  }
  return [...affected];
}
