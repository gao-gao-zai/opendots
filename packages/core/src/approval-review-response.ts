// SPDX-License-Identifier: GPL-3.0-or-later
import { CommandRejected, type ApprovalReviewUsage, type Request } from "@opendots/contracts";
import type { Draft } from "./draft.ts";
import type { StateView } from "./state.ts";
import { setAgent } from "./handlers/helpers.ts";
import { stopAgent } from "./handlers/lifecycle.ts";
import { validateAgentApproval } from "./handlers/request.ts";

/** 只按已核对的原生协议选项回复，不使用模型生成的选项编号或显示文案。 */
export function approvalReviewOption(r: Request, decision: "allow_once" | "deny"): string | null {
  const methods: Record<string, readonly [string, string]> = {
    "builtin/tool_approval": ["allow_once", "deny"],
    "can_use_tool": ["allow", "deny"],
    "item/commandExecution/requestApproval": ["accept", "decline"],
    "item/fileChange/requestApproval": ["accept", "decline"],
    "execCommandApproval": ["approved", "denied"],
    "applyPatchApproval": ["approved", "denied"],
  };
  let id = r.kind === "spawn_approval" ? (decision === "allow_once" ? "approve" : "reject") : methods[r.nativeMethod ?? ""]?.[decision === "allow_once" ? 0 : 1];
  if (decision === "deny" && (r.nativeMethod === "session/request_permission" || r.nativeMethod === "antigravity/tool_approval")) {
    const raw = r.nativeParams as { options?: { optionId?: unknown; kind?: unknown }[] } | null;
    const option = Array.isArray(raw?.options) ? raw.options.find((o) => o?.kind === "reject_once" && typeof o.optionId === "string" && r.options.some((actual) => actual.id === o.optionId)) : null;
    id = typeof option?.optionId === "string" ? option.optionId : undefined;
  }
  return id && r.options.some((o) => o.id === id) ? id : null;
}

/** 拒绝也不能发往已处理的请求、其他轮次或新的进程。 */
export function approvalReviewTargetProblem(view: StateView, r: Request): string | null {
  const spawn = r.kind === "spawn_approval";
  if ((!spawn && r.kind !== "agent_approval") || r.status !== "pending" || r.responseCapability !== (spawn ? "platform" : "live")) return "审批已处理或已失效";
  const a = r.agentId ? view.get("agents", r.agentId) : null;
  if (!a || a.archivePending || (spawn ? a.status !== "queued" || a.spawnApprovalRequestId !== r.id : !a.sessionLoaded || a.generation !== r.generation || a.currentTurnId !== r.turnId || !["waiting", "running"].includes(a.status))) return "Agent 会话、轮次或派活状态已变化";
  return a.interruptRequested ? "Agent 正在中断，旧审核不能继续生效" : null;
}

/** 审核失败即拒绝；无法通过协议拒绝时停止当前 Agent，不能悬挂给人工。 */
export function settleApprovalReview(d: Draft, r: Request, decision: "allow_once" | "deny", reason: string, usage: ApprovalReviewUsage | null = null): void {
  const audit = r.autoReview;
  if (!audit) return;
  reason = reason.trim().slice(0, 2000) || "无法确认本次操作已获授权，拒绝执行";
  const finish = (status: "allowed" | "denied" | "stale", note = reason) => {
    const current = d.get("requests", r.id)!;
    d.put("requests", { ...current, autoReview: { ...audit, status, reason: note, completedAt: d.now, usage } });
  };
  const targetProblem = approvalReviewTargetProblem(d, r);
  if (targetProblem) { finish("stale", targetProblem); return; }
  const a = d.get("agents", r.agentId!)!;
  let optionId = approvalReviewOption(r, decision);
  if (decision === "allow_once" && optionId) {
    // 派活已经按运行器、权限上限和当前状态校验；原生工具协议只适用于工具审批。
    if (r.kind === "agent_approval") {
      try { validateAgentApproval(d, a, r, optionId); }
      catch (e) {
        if (!(e instanceof CommandRejected)) throw e;
        decision = "deny"; reason = `平台权限边界拒绝本次请求：${e.message}`;
        optionId = approvalReviewOption(r, "deny");
      }
    }
  } else if (decision === "allow_once") {
    decision = "deny"; reason = "审核结果没有对应的已核对单次选项，拒绝本次请求";
    optionId = approvalReviewOption(r, "deny");
  }
  if (!optionId) {
    reason = `${reason}；原生协议缺少已核对的拒绝选项，已请求停止 Agent`;
    d.put("requests", { ...r, status: "expired", responseCapability: "not_resumable", notResumableReason: reason, resolvedAt: d.now });
    finish("denied");
    stopAgent(d, a.id, { by: "platform", reason, silent: false });
    return;
  }
  if (r.kind === "spawn_approval") {
    d.put("requests", { ...r, status: "resolved", response: { decision: decision === "allow_once" ? "approve" : "reject", note: reason }, answeredBy: "auto_review", answeredAt: d.now, resolvedAt: d.now });
    setAgent(d, a.id, { spawnApprovalRequestId: null, queuedReason: null });
    finish(decision === "allow_once" ? "allowed" : "denied");
    if (decision === "deny") stopAgent(d, a.id, { by: "platform", reason: `独立审核拒绝派活：${reason}`, silent: false });
  } else {
    d.put("requests", { ...r, status: "answered", response: { optionId, text: null, reason }, answeredBy: "auto_review", answeredAt: d.now });
    d.effect({ type: "agent.respond", payload: { agentId: a.id, requestId: r.id, response: { kind: "decision", optionId, reason } } });
    finish(decision === "allow_once" ? "allowed" : "denied");
  }
}
