// SPDX-License-Identifier: GPL-3.0-or-later
import { PRESET_RANK, type Agent, type Request, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";
import { dependenciesReady, managedAgentProblem, workOrderCost } from "@opendots/core";
import { executionState } from "../console/order-summary.ts";
import { inScope, resources } from "../console/resources.ts";
import { remoteSteps } from "./steps.ts";

// Only the existing platform spawn decision has a complete, reviewable remote
// action. Native tool approvals, workflows, merges and secret prompts stay local.
export function remoteSpawnApproval(store: ReadStore, now: string, w: WorkOrder, r: Request, a: Agent) {
  const m = w.managed, data = r.data as { workOrderId?: unknown; noSandboxRisk?: unknown } | null;
  const dot = store.get("dots", w.dotId);
  const steps = remoteSteps(w);
  const active = w.plan.filter(s => s.status === "in_progress");
  const step = active[0];
  // Reuse the original single-step dispatch; no future step is authorized here.
  if (!steps || (w.plan.length && (active.length !== 1 || !step?.managed ||
      step.agentIds.length !== 1 || step.agentIds[0] !== a.id ||
      w.plan.some(s => !["pending", "done", "in_progress"].includes(s.status)) ||
      w.plan.some(s => s.status === "done" && (!s.managed?.proof || s.managed.proof.revision !== m?.revision)) ||
      (step.managed.kind === "review" && a.preset !== "read_only") ||
      (a.preset !== "read_only" && w.plan.some(s => s.status === "done" && s.managed?.kind === "review"))))) return null;
  const instruction = !step ? "" : "\n\n本次仅处理步骤 · " + step.title +
    (step.managed?.kind === "review" ? "\n独立只读审查。直接检查固定工作区的原始产物，逐项复核并报告依据和缺口，不修改文件。" : "");
  if (!m || !dot || dot.archivedAt || !["idle", "running"].includes(dot.status) || dot.rotating || dot.compacting ||
      r.kind !== "spawn_approval" || r.status !== "pending" || r.responseCapability !== "platform" ||
      r.dotId !== w.dotId || r.agentId !== a.id || data?.workOrderId != null && data.workOrderId !== w.id || data?.noSandboxRisk ||
      a.dotId !== w.dotId || a.workOrderId !== w.id || a.spawnApprovalRequestId !== r.id || a.status !== "queued" ||
      a.executionKind !== "workspace" || a.machineId || !a.workspaceId || a.network || a.effectiveNetwork || a.allowSharedWrite ||
      !["read_only", "workspace_write"].includes(a.preset) || (a.levelRequested ?? a.preset) !== a.preset ||
      PRESET_RANK[a.preset] > PRESET_RANK[dot.permissionCeiling] ||
      a.brief !== w.description + instruction + "\n\n验收要求\n" + w.acceptanceCriteria ||
      w.status !== "working" || m.paused || m.blockedBy || m.strictBudget || m.inputs?.length ||
      m.agentId !== a.id || m.repair || m.workflowTurnsUsed || !dependenciesReady(store, m) ||
      managedAgentProblem(store, a, now) || !w.budget.costUsd || w.budget.costUsd > 10000 ||
      w.budget.reached || workOrderCost(store, w.id) >= w.budget.costUsd) return null;
  const target = inScope(store, resources(store, now), w);
  if (!target?.ready || target.scope.kind !== "project" || target.scope.workspaceId !== a.workspaceId ||
      !target.runtimes.some(rt => rt.id === a.runtimeId)) return null;
  const status = executionState(store, w, target.machine);
  if (status.needsCheck || status.costPending) return null;
  const needsVerification = !!step || a.preset !== "read_only" || w.budget.costUsd > 1;
  const summary = ["本机项目 · " + (a.preset === "read_only" ? "只读" : "允许工作区写入") + " · 执行器断网",
    a.id, a.runtimeId, "模型 · " + (a.model ?? "驱动默认模型"), "预算 USD " + w.budget.costUsd, w.description, "原执行器验收文本 · " + w.acceptanceCriteria,
    "验收 · " + m.criteria.map(c => c.title +
      (c.rule?.checkName ? " · 平台检查 " + c.rule.checkName : "") +
      (c.rule?.applicableWhen ? " · 适用条件 " + c.rule.applicableWhen : "")).join("；"),
    ...(step ? ["仅批准原步骤 · " + step.id + " · " + step.title + " · " + step.managed!.kind,
      "原步骤依赖 · " + (step.dependsOn.join("、") || "无"),
      ...w.plan.filter(s => s.status === "done").map(s => "已核对前置 · " + s.id + " · " + s.title +
        " · 轮次 " + s.managed!.proof!.turnId + " · 版本 " + s.managed!.proof!.revision),
      "后续步骤另行派发；不授予合并、发布、密钥或原生工具审批权限。"] : [])].join("\n");
  if (summary.length > 4000) return null;
  return { needsVerification, summary, target };
}
