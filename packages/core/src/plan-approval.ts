// SPDX-License-Identifier: GPL-3.0-or-later
import { runtimeDefaultModel, supportsGoalExecution, type Agent, type GoalScope } from "@opendots/contracts";
import type { StateView } from "./state.ts";
import { sha256Hex } from "./sha256.ts";

/** Bind the registered local target as well as IDs; a path change requires a new approval. */
export function planTargetFingerprint(view: Pick<StateView, "get">, scope: GoalScope): string | null {
  if (scope.kind !== "project" || !scope.workspaceId) return null;
  const project = view.get("projects", scope.projectId);
  const ws = view.get("workspaces", scope.workspaceId);
  if (!project || project.machineId !== null || !ws || ws.machineId !== null || ws.projectId !== project.id ||
      ws.status !== "ready" || ws.kind === "merge_temp" || ws.workOrderId) return null;
  return sha256Hex(JSON.stringify([project.id, project.rootPath, ws.id, ws.projectId, ws.path, ws.kind, ws.branch]));
}

/** Reused by the queue and the supervisor immediately before a native call. This never mutates an attempt. */
export function approvedPlanAgentProblem(view: StateView, a: Agent, now: string): string | null {
  const m = a.workOrderId ? view.get("workOrders", a.workOrderId)?.managed : null;
  const approval = m?.planApproval;
  if (!m || !approval) return null;
  if (approval.revision !== m.revision || a.runtimeId !== approval.runtimeId || a.machineId !== null ||
      a.executionKind !== "workspace" || a.preset !== "read_only" || a.network || a.effectiveNetwork ||
      m.originPermits?.length || planTargetFingerprint(view, m.scope) !== approval.targetFingerprint)
    return "原计划批准的版本、工作区或只读范围已变化，请重新核对";
  // A start acknowledgement or native turn observation proves the original call was sent.
  // Expiry must not reinterpret an already sent or uncertain call as an unsent one.
  const turn = a.currentTurnId ? view.get("agentTurns", a.currentTurnId) : null;
  if (!a.briefSent && !turn?.nativeTurnId && !(approval.expires > Date.parse(now)))
    return "原计划批准已过期，尚未发出的检查需要重新确认";
  const rt = view.get("agentRuntimes", a.runtimeId);
  const version = approval.runtimeVersion;
  if (!rt || rt.machineId !== null || !supportsGoalExecution(rt, false, "read_only") ||
      rt.accountId !== version.accountId || rt.updatedAt !== version.updatedAt ||
      (rt.status.loginGeneration ?? null) !== version.loginGeneration ||
      runtimeDefaultModel(rt, view.settings().codex.defaultModel) !== version.defaultModel || a.model !== version.defaultModel)
    return "原计划批准的执行器、登录或实际隔离能力已变化，请重新核对";
  const account = view.get("accounts", a.accountId);
  if (account?.limitedUntil && account.limitedUntil > now)
    return "原计划批准的账号当前受限，未发出新的检查";
  return null;
}
