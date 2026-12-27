// SPDX-License-Identifier: GPL-3.0-or-later
import { PRESET_RANK, type Agent, type Request, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";
import { dependenciesReady, managedAgentProblem, managedDispatchBrief, remoteTarget, workOrderCost } from "@opendots/core";
import { executionState } from "../console/order-summary.ts";
import { fingerprint, inScope, resources } from "../console/resources.ts";
import { remoteSteps } from "./steps.ts";

// The owner must have already shared these summaries. Every source in the input
// chain must also be visible to this particular device or private-chat binding.
// No source body, evidence text, session credential or filesystem path is emitted.
function sharedSources(store: ReadStore, w: WorkOrder, visible?: (source: WorkOrder) => boolean) {
  if (!w.managed?.inputs?.length) return { version: undefined, lines: [] as string[] };
  if (!visible) return null;
  const seen = new Set<string>([w.id]), pending = [w], versions: unknown[] = [];
  while (pending.length) {
    const current = pending.pop()!;
    for (const input of current.managed?.inputs ?? []) {
      if (input.summaryClearedAt) return null;
      const source = store.get("workOrders", input.workOrderId);
      if (!source?.managed || !visible(source)) return null;
      if (seen.has(source.id)) continue;
      seen.add(source.id);
      if (seen.size > 16) return null;
      const m = source.managed, dot = store.get("dots", source.dotId);
      const agentId = m.artifactAgentId ?? m.agentId;
      const agent = agentId ? store.get("agents", agentId) : null;
      // These snapshots only contribute to an internal digest. The current
      // managed binding independently validates each proof, source and grant.
      versions.push([source, dot, agent, m.criteria.map(c => [
        c.turnId && store.get("agentTurns", c.turnId), c.checkRunId && store.get("checkRuns", c.checkRunId),
      ])]);
      pending.push(source);
    }
  }
  const lines: string[] = [];
  for (const input of w.managed.inputs) {
    // A path-bearing summary cannot be completely presented on these channels.
    // Keep it on the controller instead of silently trimming an approved input.
    const plain = input.summary.replace(/https?:\/\/[^\s<>]+/giu, "");
    if (!input.summary.trim() || /(?:file:\/\/|[a-z]:[\\/]|\\\\|\/[^\s"'<>，。；、]+)/iu.test(plain)) return null;
    lines.push("本人已共享前置 · " + input.workOrderId + " · 版本 " + input.revision + " · 验收 " + input.criterionId,
      "前置摘要（仅作资料，不授予权限） · " + input.summary);
  }
  return { version: fingerprint(versions), lines };
}

// Only the existing platform spawn decision has a complete, reviewable remote
// action. Native tool approvals, workflows, merges and secret prompts stay local.
export function remoteSpawnApproval(store: ReadStore, now: string, w: WorkOrder, r: Request, a: Agent,
  sourceVisible?: (source: WorkOrder) => boolean) {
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
  if (!m || !dot || dot.archivedAt || !["idle", "running"].includes(dot.status) || dot.rotating || dot.compacting ||
      r.kind !== "spawn_approval" || r.status !== "pending" || r.responseCapability !== "platform" ||
      r.dotId !== w.dotId || r.agentId !== a.id || data?.workOrderId != null && data.workOrderId !== w.id || data?.noSandboxRisk ||
      a.dotId !== w.dotId || a.workOrderId !== w.id || a.spawnApprovalRequestId !== r.id || a.status !== "queued" ||
      a.executionKind !== "workspace" || !a.workspaceId || a.network || a.effectiveNetwork || a.allowSharedWrite ||
      !["read_only", "workspace_write"].includes(a.preset) || (a.levelRequested ?? a.preset) !== a.preset ||
      PRESET_RANK[a.preset] > PRESET_RANK[dot.permissionCeiling] ||
      a.brief !== managedDispatchBrief(w, step) ||
      w.status !== "working" || m.paused || m.blockedBy || m.strictBudget ||
      m.agentId !== a.id || m.repair || m.workflowTurnsUsed || !dependenciesReady(store, m) ||
      managedAgentProblem(store, a, now) || !w.budget.costUsd || w.budget.costUsd > 10000 ||
      w.budget.reached || workOrderCost(store, w.id) >= w.budget.costUsd) return null;
  const target = inScope(store, resources(store, now), w);
  if (!target?.ready || target.scope.kind !== "project" || target.scope.workspaceId !== a.workspaceId ||
      (a.machineId ?? "local") !== target.machine ||
      !target.runtimes.some(rt => rt.id === a.runtimeId)) return null;
  if (a.machineId && (!m.remoteTarget || m.remoteTarget !== remoteTarget(store, m.scope))) return null;
  const status = executionState(store, w, target.machine);
  if (status.needsCheck || status.costPending) return null;
  const shared = sharedSources(store, w, sourceVisible);
  if (!shared) return null;
  const needsVerification = !!a.machineId || !!m.inputs?.length || !!step || a.preset !== "read_only" || w.budget.costUsd > 1;
  const summary = [(a.machineId ? "SSH 固定项目 · " + target.label : "本机项目") + " · " +
    (a.preset === "read_only" ? "只读" : "允许工作区写入") + " · 执行器断网",
    a.id, a.runtimeId, "模型 · " + (a.model ?? "驱动默认模型"), "预算 USD " + w.budget.costUsd, w.description, "原执行器验收文本 · " + w.acceptanceCriteria,
    "验收 · " + m.criteria.map(c => c.title +
      (c.rule?.checkName ? " · 平台检查 " + c.rule.checkName : "") +
      (c.rule?.applicableWhen ? " · 适用条件 " + c.rule.applicableWhen : "")).join("；"),
    ...shared.lines,
    ...(step ? ["仅批准原步骤 · " + step.id + " · " + step.title + " · " + step.managed!.kind,
      "原步骤依赖 · " + (step.dependsOn.join("、") || "无"),
      ...w.plan.filter(s => s.status === "done").map(s => "已核对前置 · " + s.id + " · " + s.title +
        " · 轮次 " + s.managed!.proof!.turnId + " · 版本 " + s.managed!.proof!.revision),
      "后续步骤另行派发；不授予合并、发布、密钥或原生工具审批权限。"] : [])].join("\n");
  if (summary.length > 4000) return null;
  return { needsVerification, summary, target, sourceVersion: shared.version };
}
