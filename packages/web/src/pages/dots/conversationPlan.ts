// SPDX-License-Identifier: GPL-3.0-or-later
import { PlanEdit, sha256Hex, type ConversationPlan, type Dot, type PlanItem } from "@opendots/contracts";
import type { DialogueReference } from "./dialogue.ts";

export const conversationPlansPath = (dotId: string) => `/dots/${encodeURIComponent(dotId)}/plans`;
export const conversationPlansKey = (dot: Pick<Dot, "id" | "currentSessionId" | "contextGeneration">) =>
  ["conversationPlans", dot.id, dot.currentSessionId, dot.contextGeneration ?? 1] as const;
export const planOrigin = (dot: Pick<Dot, "currentSessionId" | "contextGeneration">) =>
  ({ sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 });
export function planPreviewKey(dot: Dot, text: string, reference?: DialogueReference, suggestionId?: string) {
  return "opendots:plan-preview:" + sha256Hex(JSON.stringify([conversationPlansKey(dot), text, suggestionId ? { suggestionId } : reference ?? null]));
}
/** Project, owner and account options carry IDs; labels never resolve a resource. */
export function planEdit(item: PlanEdit): PlanEdit {
  return { title: item.title, description: item.description, criterion: item.criterion,
    projectId: item.projectId, workspaceId: item.workspaceId, dotId: item.dotId,
    runtimeId: item.runtimeId, ...(item.dependsOn?.length && { dependsOn: item.dependsOn }), budgetUsd: item.budgetUsd };
}
export function planEdits(plan: ConversationPlan): PlanEdit[] { return plan.items.map(planEdit); }
export function planEditsValid(edits: PlanEdit[]) { return edits.every(item => PlanEdit.safeParse(planEdit(item)).success); }
export function planEditChanged(plan: ConversationPlan, edits: PlanEdit[]) {
  return JSON.stringify(planEdits(plan)) !== JSON.stringify(edits.map(planEdit));
}
export function changePlanResource(item: PlanEdit, field: "projectId" | "workspaceId" | "dotId" | "runtimeId", id: string): PlanEdit {
  const next = { ...item, [field]: id || null };
  // Dependent choices from a different scope must not survive a range edit.
  if (field === "projectId") { next.workspaceId = null; next.dotId = null; next.runtimeId = null; }
  if (field === "workspaceId") { next.dotId = null; next.runtimeId = null; }
  if (field === "dotId") next.runtimeId = null;
  return next;
}
export function planCanApprove(plan: ConversationPlan, item: PlanItem, now: number) {
  return !["approved", "discarded"].includes(plan.state) && plan.expires > now && plan.approveUntil > now &&
    !item.attempt && item.issues.length === 0 && !!item.projectId && !!item.workspaceId && !!item.dotId && !!item.runtimeId;
}
export const planStateLabel = (state: ConversationPlan["state"]) => ({
  preview: "待核对", saved: "仅保存，未执行", partial: "部分已批准，其余仍是草案", approved: "已批准", discarded: "已放弃，未批准的项目不执行",
})[state];
export function planAttemptLabel(state: string) {
  const labels: Record<string, string> = { queued: "排队中", starting: "正在启动", running: "检查进行中", waiting_approval: "等待批准",
    waiting_input: "等待补充", paused: "已暂停", completed: "检查已结束，结果请核对原记录", done: "检查已结束，结果请核对原记录",
    stopping: "正在停止，等待执行器确认", stopped: "执行器已停止", interrupted: "执行中断，请核对记录",
    waiting: "等待补充或审批", limited: "执行受限", finishing: "正在结束", idle: "等待核对结果", failed: "检查失败", cancelled: "已取消", unknown: "执行结果待核实", result_unknown: "执行结果待核实" };
  return labels[state] ?? `状态待核实（${state}）`;
}
