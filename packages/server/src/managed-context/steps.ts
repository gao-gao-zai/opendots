// SPDX-License-Identifier: GPL-3.0-or-later
import { executionHead, unresolvedCost } from "@opendots/core";
import { ManagedStep, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

// Remote revisions may reset work, but can never silently remove or edit a plan.
// A dedicated workflow retains its own account and approval checks on the controller.
export function remoteSteps(w: WorkOrder): ManagedStep[] | null {
  if (!w.managed || w.executionPolicy.strategy === "workflow" || w.managed.workflowTurnsUsed) return null;
  const steps: ManagedStep[] = [];
  for (const s of w.plan) {
    const step = ManagedStep.safeParse({ title: s.title, kind: s.managed?.kind,
      dependsOn: s.dependsOn.map(id => w.plan.findIndex(p => p.id === id)) });
    if (!step.success) return null;
    steps.push(step.data);
  }
  return steps;
}

// These filters control available choices only. The command bus checks proofs,
// runtime identity, origin permits, budget and current scope before committing.
export function dispatchSteps(w: WorkOrder) {
  const m = w.managed;
  if (!m || m.changedHead || !remoteSteps(w) || w.plan.some(s => s.status === "in_progress" ||
      (s.status === "done" && s.managed?.proof?.revision !== m.revision)) ||
      m.criteria.some(c => c.status !== "pending" && !(c.status === "failed" && c.source === "check"))) return [];
  return w.plan.filter(s => s.status === "pending" && s.dependsOn.every(id =>
    w.plan.some(prior => prior.id === id && prior.status === "done" && prior.managed?.proof)));
}

export function stepWritable(w: WorkOrder, id?: string) {
  if (!w.plan.length) return !id && !!remoteSteps(w);
  return dispatchSteps(w).some(s => s.id === id && s.managed?.kind === "execute") &&
    !w.plan.some(s => s.managed?.kind === "review" && s.status === "done");
}

export function remoteStepAttempt(store: ReadStore, w: WorkOrder) {
  const step = w.plan.find(s => s.status === "in_progress");
  const id = w.managed?.agentId;
  if (!id || !step || step.agentIds[0] !== id || !remoteSteps(w)) return null;
  const agent = store.get("agents", id);
  const turn = store.find("agentTurns", { agentId: id }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
  if (!agent || agent.workOrderId !== w.id || agent.dotId !== w.dotId || !turn || turn.workOrderId !== w.id ||
      turn.status === "running" || turn.finishLost || unresolvedCost(turn)) return null;
  const check = turn.checkRunId ? store.get("checkRuns", turn.checkRunId) : null;
  if (turn.checkRunId && (!check || check.turnId !== turn.id || check.agentId !== id ||
      check.workspaceId !== agent.workspaceId || !check.completedAt)) return null;
  return { stepId: step.id, turnId: turn.id, status: turn.status, report: turn.report?.status, checkStatus: check?.status,
    checkRunId: check?.id, checkpointCommit: turn.checkpointCommit ?? undefined,
    proofHead: executionHead(agent, turn), checkTree: check?.tree ?? undefined };
}
