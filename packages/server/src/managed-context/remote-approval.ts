// SPDX-License-Identifier: GPL-3.0-or-later
import { PRESET_RANK, type Agent, type Request, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";
import { dependenciesReady, workOrderCost } from "@opendots/core";
import { executionState } from "../console/order-summary.ts";
import { inScope, resources } from "../console/resources.ts";

// Only the existing platform spawn decision has a complete, reviewable remote
// action. Native tool approvals, workflows, merges and secret prompts stay local.
export function remoteSpawnApproval(store: ReadStore, now: string, w: WorkOrder, r: Request, a: Agent) {
  const m = w.managed, data = r.data as { workOrderId?: unknown; noSandboxRisk?: unknown } | null;
  const dot = store.get("dots", w.dotId);
  if (!m || !dot || dot.archivedAt || !["idle", "running"].includes(dot.status) || dot.rotating || dot.compacting ||
      r.kind !== "spawn_approval" || r.status !== "pending" || r.responseCapability !== "platform" ||
      r.dotId !== w.dotId || r.agentId !== a.id || data?.workOrderId != null && data.workOrderId !== w.id || data?.noSandboxRisk ||
      a.dotId !== w.dotId || a.workOrderId !== w.id || a.spawnApprovalRequestId !== r.id || a.status !== "queued" ||
      a.executionKind !== "workspace" || a.machineId || !a.workspaceId || a.network || a.effectiveNetwork || a.allowSharedWrite ||
      !["read_only", "workspace_write"].includes(a.preset) || (a.levelRequested ?? a.preset) !== a.preset ||
      PRESET_RANK[a.preset] > PRESET_RANK[dot.permissionCeiling] ||
      a.brief !== w.description + "\n\n验收要求\n" + w.acceptanceCriteria ||
      w.plan.length || w.status !== "working" || m.paused || m.blockedBy || m.strictBudget || m.inputs?.length ||
      m.agentId !== a.id || !dependenciesReady(store, m) || !w.budget.costUsd || w.budget.costUsd > 10000 ||
      w.budget.reached || workOrderCost(store, w.id) >= w.budget.costUsd) return null;
  const target = inScope(store, resources(store, now), w);
  if (!target?.ready || target.scope.kind !== "project" || target.scope.workspaceId !== a.workspaceId ||
      !target.runtimes.some(rt => rt.id === a.runtimeId)) return null;
  const status = executionState(store, w, target.machine);
  if (status.needsCheck || status.costPending) return null;
  const needsVerification = a.preset !== "read_only" || w.budget.costUsd > 1;
  const summary = ["本机项目 · " + (a.preset === "read_only" ? "只读" : "允许工作区写入") + " · 执行器断网",
    a.id, a.runtimeId, "模型 · " + (a.model ?? "驱动默认模型"), "预算 USD " + w.budget.costUsd, w.description,
    "验收 · " + m.criteria.map(c => c.title).join("；")].join("\n");
  return { needsVerification, summary, target };
}
