// SPDX-License-Identifier: GPL-3.0-or-later
import type { EffectResultOf } from "@opendots/contracts";
import { approvalReviewPolicyHash, approvalReviewProblem, approvalReviewRequestHash } from "../approval-review.ts";
import { settleApprovalReview } from "../approval-review-response.ts";
import type { Draft } from "../draft.ts";
import type { HandlerMap } from "../decide.ts";
import { must, reject } from "./helpers.ts";
import { staleSpawnReason } from "./agent.ts";

export const approvalReviewHandlers: Pick<HandlerMap, "approval_review.claim"> = {
  "approval_review.claim"(d, cmd) {
    if (cmd.actor !== "runtime") reject("forbidden", "只有独立审核运行器能认领审核");
    const p = cmd.body.payload;
    const r = must(d, "requests", p.requestId);
    const audit = r.autoReview;
    if (!audit || audit.status !== "queued" || audit.requestHash !== p.requestHash || audit.policyHash !== p.policyHash) reject("conflict", "审核已被认领或上下文不匹配");
    const problem = approvalReviewProblem(d, r, d.now)
      ?? (approvalReviewRequestHash(d, r) !== audit.requestHash || approvalReviewPolicyHash(d.settings()) !== audit.policyHash ? "请求或审核设置已变化" : null)
      ?? (r.kind === "spawn_approval" && r.agentId ? staleSpawnReason(d, must(d, "agents", r.agentId)) : null);
    if (problem) {
      settleApprovalReview(d, r, "deny", problem);
      d.result = { claimed: false }; return;
    }
    d.put("requests", { ...r, autoReview: { ...audit, status: "reviewing", startedAt: d.now, reason: "独立模型正在审核" } });
    d.result = { claimed: true };
  },
};

export function applyApprovalReview(d: Draft, requestId: string, requestHash: string, policyHash: string,
  result: EffectResultOf<"approval.review"> | null, error: string | null): void {
  const r = d.get("requests", requestId);
  const audit = r?.autoReview;
  if (!r || !audit || audit.requestHash !== requestHash || audit.policyHash !== policyHash || !["queued", "reviewing"].includes(audit.status)) return;
  const usage = result?.usage ?? null;
  const problem = approvalReviewProblem(d, r, d.now)
    ?? (approvalReviewRequestHash(d, r) !== requestHash || approvalReviewPolicyHash(d.settings()) !== policyHash ? "审核期间请求或设置已变化" : null)
    ?? (audit.status !== "reviewing" ? "审核未成功认领" : null)
    ?? (r.kind === "spawn_approval" && r.agentId ? staleSpawnReason(d, must(d, "agents", r.agentId)) : null)
    ?? (d.settings().approvalReview.dailyCostUsd !== null && usage?.costUsd == null ? "本次审核费用未知，无法核对金额上限" : null);
  const detail = result?.verdict.decision !== "allow_once" ? result?.verdict.reason ?? error : error;
  const reason = problem ? (detail && detail !== problem ? `${problem}；${detail}` : problem) : result?.verdict.reason ?? error ?? "审核未完成，拒绝本次请求";
  // manual 仅用于兼容旧结果；任何未明确批准的结果都按拒绝结束本次审批。
  const decision = !problem && result?.verdict.decision === "allow_once" ? "allow_once" : "deny";
  settleApprovalReview(d, r, decision, reason, usage);
}
