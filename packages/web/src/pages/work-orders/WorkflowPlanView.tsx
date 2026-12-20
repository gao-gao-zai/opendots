// SPDX-License-Identifier: GPL-3.0-or-later
// 审批卡和任务详情共用的只读预览。显示审批卡时无需加载推进、取消和产物操作。
import type { Enforcement, RuntimeKind, Workflow, WorkflowBinding, WorkflowRuntimeSnapshot } from "@opendots/contracts";
import { enforcement, enforcementText } from "@opendots/contracts";
import { useRuntimes } from "../../api/runtimes.ts";
import { Fold } from "../../components/ui.tsx";
import { preset as presetLabel } from "../../i18n/zh.ts";
import { WorkspaceName } from "../agents/AgentBits.tsx";
import { modelSourceLabel, priceConditionText, tokenPriceText } from "../settings/modelProfiles.ts";
import { WORKFLOW_BUDGET_NOTE } from "./workflows.ts";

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
