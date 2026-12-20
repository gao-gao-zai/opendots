// SPDX-License-Identifier: GPL-3.0-or-later
import { useRef, useState } from "react";
import type { Enforcement, RuntimeKind, Workflow, WorkflowArtifact, WorkflowBinding, WorkflowRuntimeSnapshot, WorkOrder } from "@opendots/contracts";
import { enforcement, enforcementText } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useRuntimes } from "../../api/runtimes.ts";
import { useWorkflowArtifact, useWorkflowArtifacts, useWorkflows } from "../../api/workflows.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { AgentLink } from "../../components/links.tsx";
import { Section } from "../../components/Layout.tsx";
import { Markdown } from "../../components/Markdown.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { preset as presetLabel } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { WorkspaceName } from "../agents/AgentBits.tsx";
import { modelSourceLabel, priceConditionText, tokenPriceText } from "../settings/modelProfiles.ts";
import { WORKFLOW_ACTION_LABELS, WORKFLOW_BUDGET_NOTE, WORKFLOW_KIND_LABELS, WORKFLOW_STATE_LABELS, workflowActionBlock, workflowActions, workflowRemaining } from "./workflows.ts";
import type { WorkflowAction } from "./workflows.ts";

export interface WorkflowApprovalRole { runtimeId: string; model: string; accountId: string; driver: RuntimeKind; effectiveNetwork: boolean; enforcement: Enforcement }

export function WorkflowRole({ label, binding, snapshot, frozen }: { label: string; binding: WorkflowBinding; snapshot?: WorkflowRuntimeSnapshot; frozen?: WorkflowApprovalRole }) {
  const runtimes = useRuntimes();
  const rt = runtimes.data?.items.find((r) => r.id === binding.runtimeId);
  const actual = rt ? enforcement(rt, binding.preset, binding.network) : null;
  return <div className="wf-role">
    <strong>{label}</strong><span>{snapshot ? snapshot.kind === "codex" ? "Codex" : snapshot.kind === "claude" ? "Claude" : snapshot.kind === "antigravity" ? "Antigravity" : "ACP" : rt?.name ?? "所选智能体"} · <code>{binding.model}</code> · {presetLabel[binding.preset]} · {binding.network ? "请求联网" : "请求关闭联网"}</span>
    {frozen ? <p className="muted small">申请时的实际限制：{enforcementText({ id: frozen.runtimeId, kind: frozen.driver }, frozen.enforcement)} · {frozen.effectiveNetwork ? "实际可联网" : "实际断网"}</p> : rt && actual && <p className="muted small">当前条目能力：{enforcementText(rt, actual)}</p>}
    {(snapshot?.accountId ?? frozen?.accountId ?? rt?.accountId) && <p className="muted small">绑定账号：{snapshot?.accountId ?? frozen?.accountId ?? rt?.accountId}</p>}
  </div>;
}

export function WorkflowPlanView({ workflow: w, approvalRoles = [] }: { workflow: Workflow; approvalRoles?: readonly WorkflowApprovalRole[] }) {
  return <div className="set-stack">
    {w.managedRevision && <p>受管任务第 {w.managedRevision} 版 · 实现后新开只读验证会话，完成后仍需逐项核对。
      {w.managedReserveUsd && <>每阶段预留 {w.managedReserveUsd} 美元，按目标共享预算逐次核对。</>}</p>}
    <p className="msg-text">{w.plan.rationale}</p>
    <p className="small">项目工作区：<WorkspaceName workspaceId={w.workspaceId} />{w.plan.changeScope.length > 0 && <> · 范围：{w.plan.changeScope.join("、")}</>}</p>
    <WorkflowRole label="调查设计" binding={w.plan.design} snapshot={w.runtimeSnapshot.find((r) => r.runtimeId === w.plan.design.runtimeId)} frozen={approvalRoles.find((r) => r.runtimeId === w.plan.design.runtimeId && r.model === w.plan.design.model)} />
    <WorkflowRole label="编码实现" binding={w.plan.implementation} snapshot={w.runtimeSnapshot.find((r) => r.runtimeId === w.plan.implementation.runtimeId)} frozen={approvalRoles.find((r) => r.runtimeId === w.plan.implementation.runtimeId && r.model === w.plan.implementation.model)} />
    <p className="small">调查设计最多 {w.plan.limits.maxDesignTurns} 轮，实现与验收共用最多 {w.plan.limits.maxImplementationTurns} 轮，设计咨询最多 {w.plan.limits.maxConsultations} 次。阶段和次数由平台限制；CLI 内部往返不等于一次阶段。</p>
    <p className="small">已报费用软上限：{w.plan.limits.budgetUsd === null ? "未设（订阅或未知价格无法准确估算）" : `$${w.plan.limits.budgetUsd}`}</p>
    <p className="muted small">{WORKFLOW_BUDGET_NOTE}</p>
    <Fold summary="采用的方法与资料来源">
      {w.skillSnapshot.map((s) => <p key={s.id}>{s.title} · {s.version}</p>)}
      {w.modelSnapshot.map((p) => <div key={p.id}>
        <p>{p.name} · {p.provider} · {p.modelIds.join("、")}</p>
        {p.claims.map((c, i) => <p className="muted small" key={i}>{modelSourceLabel(c.sourceKind)}：{c.text}</p>)}
        <p className="small">价格资料（不是实时账单）：{p.price ? `输入 ${tokenPriceText(p.price.inputPerM, p.price.currency, p.price.unit)}；输出 ${tokenPriceText(p.price.outputPerM, p.price.currency, p.price.unit)}；核对于 ${p.price.checkedAt}` : "未知，不能准确估算"}</p>
        {p.price?.conditions.map((c, i) => <p key={i} className="muted small">{priceConditionText(c)}</p>)}
      </div>)}
      {!w.skillSnapshot.length && !w.modelSnapshot.length && <p className="muted">没有额外资料。</p>}
    </Fold>
  </div>;
}

const ARTIFACT_LABELS = { design: "设计文档", consultation: "咨询意见", implementation_report: "实现汇报", verification_report: "验收汇报" } as const;
function ArtifactView({ artifact: a, parent }: { artifact: WorkflowArtifact; parent?: WorkflowArtifact }) {
  const [open, setOpen] = useState(false);
  const q = useWorkflowArtifact(a.id, open);
  return <details id={`wf-artifact-${a.id}`} className="fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>{ARTIFACT_LABELS[a.kind]} · 第 {a.version} 版</summary>
    <div className="fold-body">
      <p className="muted small">来自 <AgentLink agentId={a.sourceAgentId} />{a.baseCommit && <> · 代码基线 <code>{a.baseCommit.slice(0, 12)}</code></>}</p>
      {open && q.isPending && !a.body && <Loading />}
      <ErrorBox error={q.error} />
      {a.parentArtifactId && <p className="small">补充建议，关联上一版{parent ? `${ARTIFACT_LABELS[parent.kind]}（第 ${parent.version} 版）` : "文档"}；与原设计一同使用。</p>}
      <Markdown text={q.data?.body ?? a.body ?? ""} />
      <Fold summary="文档原文与校验"><pre className="ext-block">{q.data?.body ?? a.body}</pre><p className="muted small">内容校验：<code>{a.contentHash}</code></p></Fold>
      <p className="muted small">已保存的不可变文档 · 修订 {a.revision}</p>
    </div>
  </details>;
}

function WorkflowCard({ workflow: w, compact = false }: { workflow: Workflow; compact?: boolean }) {
  const [action, setAction] = useState<WorkflowAction | null>(null);
  const [question, setQuestion] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const operationKey = useRef<string | null>(null);
  const artifacts = useWorkflowArtifacts(w.id);
  const invalidate = () => [qk.workflow(w.id), qk.workflows(), qk.workflows({ workOrderId: w.workOrderId }), qk.workflowArtifacts(w.id), qk.workOrder(w.workOrderId)];
  const advance = useCommand(() => commands.workflowAdvance(w.id, { dotId: w.dotId, action: action!, operationKey: operationKey.current!, ...(action === "consult" ? { question: question.trim() } : {}) }), { invalidate, onSuccess: () => { setAction(null); operationKey.current = null; setQuestion(""); } });
  const cancel = useCommand(() => commands.workflowCancel(w.id, { dotId: w.dotId, reason: "用户在任务单中取消分工" }), { invalidate, onSuccess: () => setCancelling(false) });
  const left = workflowRemaining(w);
  const actions = workflowActions(w);
  const block = workflowActionBlock(w);
  const active = w.operations.find((o) => o.id === w.activeOperationId);
  return <div className="card card-pad wf-card">
    <div className="actions-row"><strong>{w.plan.title}</strong><StatusDot status={w.state === "blocked" || w.state === "failed" ? "failed" : w.state === "completed" ? "completed" : "running"} label={WORKFLOW_STATE_LABELS[w.state]} /></div>
    <p className="small">{active ? `当前负责：${WORKFLOW_KIND_LABELS[active.kind]}` : `当前阶段：${WORKFLOW_STATE_LABELS[w.state]}`} · 咨询剩余 {left.consultations} 次 · 实现/验收剩余 {left.implementation} 轮 {active?.agentId && <AgentLink agentId={active.agentId} />}</p>
    {w.error && <p className="notice danger">{w.error}</p>}
    {w.state === "awaiting_approval" && <p className="notice">具体分工待你决定，<a href={links.inbox()}>到收件箱查看申请</a>。</p>}
    {!compact && <Fold summary={w.authorizedAt ? "已批准的分工、权限与费用" : "建议的分工、权限与费用"}><WorkflowPlanView workflow={w} /></Fold>}
    {artifacts.data?.items.map((a) => <ArtifactView key={a.id} artifact={a} parent={artifacts.data.items.find((p) => p.id === a.parentArtifactId)} />)}
    <ErrorBox error={artifacts.error} />
    {block && !w.error && w.state !== "awaiting_approval" && !["completed", "cancelled", "failed"].includes(w.state) && <p className="muted small">{block}</p>}
    <div className="actions-row">
      {actions.map((next) => <Button key={next} size="sm" disabled={advance.isPending} onClick={() => { operationKey.current = crypto.randomUUID(); setQuestion(""); advance.reset(); setAction(next); }}>{WORKFLOW_ACTION_LABELS[next]}</Button>)}
      {!["completed", "cancelled", "failed"].includes(w.state) && <Button size="sm" disabled={cancel.isPending} onClick={() => setCancelling(true)}>取消后续分工</Button>}
    </div>
    {!compact && w.operations.length > 0 && <Fold summary="阶段记录">
      {w.operations.map((op) => <p key={op.id} className="small">{WORKFLOW_KIND_LABELS[op.kind]} · 修订 {op.revision} · {op.status === "completed" ? "已完成" : op.status === "uncertain" ? "结果未确认，未自动重跑" : op.status === "failed" ? "失败" : op.status === "cancelled" ? "已取消" : "处理中"}{op.agentId && <> · <AgentLink agentId={op.agentId} /></>}</p>)}
    </Fold>}
    <ConfirmDialog open={action !== null} title={action ? WORKFLOW_ACTION_LABELS[action] : "推进分工"} confirmLabel={action === "consult" ? "提交这次咨询" : "开始推进"} confirmVariant="primary" pending={advance.isPending || (action === "consult" && !question.trim()) || !!block} error={advance.error} onConfirm={() => advance.mutate()} onCancel={() => { if (!advance.isPending) setAction(null); }}>
      {action === "consult" ? <label className="field"><span>需要设计者回答的问题</span><textarea rows={5} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="说明设计版本、涉及文件、已经尝试的方案与影响" /><small>使用首次批准中的一次咨询额度；实现阶段必须先完成收尾，不能边写边咨询。</small></label> : <p>沿用本任务已批准的具体模型、范围与权限。已有结果会保留，超出次数或授权时由平台阻挡。</p>}
    </ConfirmDialog>
    <ConfirmDialog open={cancelling} title="取消后续分工？" confirmLabel="取消后续分工" confirmVariant="danger" pending={cancel.isPending} error={cancel.error} onConfirm={() => cancel.mutate()} onCancel={() => setCancelling(false)}>停止后续付费操作，保留已经完成的设计、汇报与实现进度；已发生的费用和文件修改不会撤销。</ConfirmDialog>
  </div>;
}

export function WorkOrderWorkflows({ workOrder, compact = false }: { workOrder: WorkOrder; compact?: boolean }) {
  const q = useWorkflows({ workOrderId: workOrder.id });
  const policy = workOrder.executionPolicy;
  if (!q.data?.items.length && !q.error && (!policy || policy.mode === "off")) return null;
  return <Section title="执行分工">
    {!workOrder.managed && policy?.mode === "ask_before_design_build" && <p className="muted small">{policy.strategy === "workflow" ? "按已批准分工执行" : policy.strategy === "single" ? "已绑定单模型；更换执行者或跨模型分工需先申请" : "执行方式待确定；跨模型分工先申请"}</p>}
    {q.data?.items.map((w) => <WorkflowCard key={w.id} workflow={w} compact={compact} />)}
    <ErrorBox error={q.error} />
  </Section>;
}
