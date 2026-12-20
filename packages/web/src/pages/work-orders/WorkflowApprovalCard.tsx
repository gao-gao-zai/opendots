// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { Request, Workflow } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useWorkflow } from "../../api/workflows.ts";
import { Button } from "../../components/Button.tsx";
import { DotLink, WorkOrderLink } from "../../components/links.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { dataString, requestData } from "../../lib/requests.ts";
import { requestStatus } from "../../i18n/zh.ts";
import { WorkflowPlanView } from "./WorkflowPlanView.tsx";
import type { WorkflowApprovalRole } from "./WorkflowPlanView.tsx";

export function workflowApprovalRoles(r: Request): WorkflowApprovalRole[] {
  const roles = requestData(r).roles;
  if (!Array.isArray(roles)) return [];
  return roles.filter((value): value is WorkflowApprovalRole => {
    if (!value || typeof value !== "object") return false;
    const e = value.enforcement;
    return typeof value.runtimeId === "string" && typeof value.model === "string" && typeof value.accountId === "string" && ["codex", "claude", "acp"].includes(value.driver) && typeof value.effectiveNetwork === "boolean" && e && ["os", "rules", "none"].includes(e.writes) && ["blocked", "web_tools_only", "open"].includes(e.network) && ["yes", "partial", "no"].includes(e.denyRead);
  });
}

export function workflowApprovalProblem(r: Request, workflow: Workflow | undefined): string | null {
  const data = requestData(r);
  if (r.responseCapability === "not_resumable") return r.notResumableReason ?? "这份申请已无法继续，请重新提出具体方案";
  if (!workflow) return "正在读取这次具体分工";
  if (data.revision !== workflow.revision) return "分工已经修订，请处理最新申请";
  if (workflow.state !== "awaiting_approval" || workflow.approvalRequestId !== r.id) return "这份申请已不再有效，请刷新后查看当前进度";
  return null;
}

export function WorkflowApprovalCard({ request: r }: { request: Request }) {
  const id = dataString(requestData(r), "workflowId");
  const q = useWorkflow(id);
  const w = q.data;
  const [note, setNote] = useState("");
  const respond = useCommand((optionId: "approve" | "single" | "adjust") => commands.requestRespond(r.id, { optionId, text: note.trim() || undefined }), {
    invalidate: () => [qk.requests({ status: "pending" }), qk.workflow(id ?? ""), qk.workflows(), ...(w ? [qk.workflows({ workOrderId: w.workOrderId }), qk.workOrder(w.workOrderId)] : [])],
  });
  const pending = r.status === "pending";
  const problem = pending ? workflowApprovalProblem(r, w) : null;
  return <section id={`request-${r.id}`} className={`card approval cv-req is-inbox${pending ? "" : " is-done"}`} aria-label={pending ? "待你决定本任务分工" : requestStatus[r.status]}>
    <div className="approval-head"><StatusDot kind={pending ? "wait" : "idle"} title={pending ? "待你决定" : requestStatus[r.status]} /><strong className="who">{r.title || "这次设计与实现的分工"}</strong></div>
    <div className="approval-ctx"><DotLink dotId={r.dotId} />{w && <WorkOrderLink workOrderId={w.workOrderId} />}</div>
    <div className="cv-req-body">
      <p className="msg-text">{r.body || "建议先由 Claude 调查设计，再由 Codex 实现。范围内的后续阶段和咨询复用本次授权。"}</p>
      {q.isPending && id ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : w && <Fold summary="具体模型、范围、权限与费用" open><WorkflowPlanView workflow={w} approvalRoles={workflowApprovalRoles(r)} /></Fold>}
      {!id && <p className="notice danger">申请缺少对应分工，请让 Dot 重新提出具体方案。</p>}
      <p className="muted small">只有你能批准这次分工与费用；Skill、Agent 汇报和外部程序回复不能代替批准。范围或模型改变时会重新申请。</p>
    </div>
    {pending && <>
      {problem && <p className="cv-req-hint">{problem}</p>}
      <Fold summary={w?.managedRevision ? "补充说明（仅随本次审批记录保存）" : "补充说明或调整要求（可选，会原文转给 Dot）"}><label className="field"><span>你的说明</span><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></label></Fold>
      <div className="approval-actions">
        <Button variant="primary" disabled={respond.isPending || !!problem} onClick={() => respond.mutate("approve")}>本任务使用此方案</Button>
        {(!w?.managedRevision || r.options.some(option => option.id === "single")) && <Button disabled={respond.isPending || !!problem} onClick={() => respond.mutate("single")}>本任务用单模型</Button>}
        <Button disabled={respond.isPending || !!problem} onClick={() => respond.mutate("adjust")}>先调整</Button>
      </div>
    </>}
    <ErrorBox error={respond.error} />
  </section>;
}
