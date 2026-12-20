// SPDX-License-Identifier: GPL-3.0-or-later
import type { Workflow, WorkflowState } from "@opendots/contracts";

export const WORKFLOW_STATE_LABELS: Record<WorkflowState, string> = {
  proposed: "分工已批准，待开始", awaiting_approval: "等你决定分工", designing: "调查设计", design_ready: "设计已交付",
  implementing: "实现", consulting: "设计咨询", verifying: "验收", completed: "已完成", blocked: "受阻", cancelled: "已取消", failed: "失败",
};
export const WORKFLOW_KIND_LABELS = { design: "调查设计", implementation: "实现", consultation: "设计咨询", verification: "验收" } as const;
export const WORKFLOW_ACTION_LABELS = { start_design: "开始调查设计", start_implementation: "开始实现", consult: "提出设计咨询", resume_implementation: "继续实现", verify: "开始验收", complete: "标记完成" } as const;
export type WorkflowAction = keyof typeof WORKFLOW_ACTION_LABELS;
export const WORKFLOW_BUDGET_NOTE = "Agent 已报费用软上限，不含协调 Dot 与压缩开销，无法硬性封顶 CLI 内部费用。订阅或费用未知时应留空，使用阶段与次数限制；未知费用不计为零。";

export function workflowRemaining(w: Workflow) {
  return { consultations: Math.max(0, w.plan.limits.maxConsultations - w.consultationsUsed), design: Math.max(0, w.plan.limits.maxDesignTurns - w.designTurnsUsed), implementation: Math.max(0, w.plan.limits.maxImplementationTurns - w.implementationTurnsUsed) };
}

/** 只有明确没有在途操作时提供阶段动作；结果不确定时保留证据，交由人工核对。 */
export function workflowActionBlock(w: Workflow): string | null {
  if (!w.authorizedAt || w.state === "awaiting_approval") return "先由你批准这份具体分工";
  if (["completed", "cancelled", "failed"].includes(w.state)) return "这套分工已经结束";
  if (w.state === "blocked" || w.operations.some((o) => o.revision === w.revision && o.status === "uncertain")) return w.error ?? "有操作结果未确认，请先核对已有进度";
  if (w.activeOperationId !== null) return "当前阶段还在进行，收尾后才能推进";
  return null;
}

export function workflowActions(w: Workflow): WorkflowAction[] {
  if (workflowActionBlock(w)) return [];
  if (w.managedRevision) {
    if (w.operations.some(op => op.status !== "completed")) return [];
    const action = (["start_design", "start_implementation", "verify", "complete"] as const)[w.operations.length];
    return action ? [action] : [];
  }
  const left = workflowRemaining(w);
  switch (w.state) {
    case "proposed": return left.design > 0 ? ["start_design"] : [];
    case "design_ready": return left.implementation > 0 ? ["start_implementation"] : [];
    case "implementing": return [...(left.implementation > 0 ? ["resume_implementation" as const] : []), ...(left.consultations > 0 ? ["consult" as const] : []), ...(left.implementation > 0 ? ["verify" as const] : [])];
    case "verifying": return ["complete"];
    default: return [];
  }
}
