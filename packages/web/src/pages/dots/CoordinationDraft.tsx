// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { dependentOrderIds, GoalCoordinationAdoption, type GoalCoordinationAnswer, type GoalCoordinationRequest,
  type WorkOrder } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, TextAreaRow } from "../../components/fields.tsx";
import { PlanFields, PlanSummary, type PlanDraft } from "../work-orders/ManagedPlan.tsx";
import { lines, type Directory } from "../work-orders/goalDraft.ts";
import { GoalTransfer } from "./GoalTransfer.tsx";

export type CoordinationSource = { request: GoalCoordinationRequest; basis: string; index: number };
export type CoordinationEdits = Map<number, { title: string; description: string; criteria: string[] }>;
export type CoordinationDone = (message: string, id?: string, remaining?: string) => void;
// Retain only model-generated text, never an adoption receipt or resource/fee authority.
export function remainingCoordinationText(answer: GoalCoordinationAnswer, adoptedIndex: number, edits?: CoordinationEdits) {
  if (answer.draft?.kind !== "extend") return undefined;
  const additions = answer.draft.additions.map((item, i) => edits?.get(i) ?? item).filter((_, index) => index !== adoptedIndex);
  return additions.length ? additions.map((item, index) =>
    `${index + 1}. ${item.title}\n要求\n${item.description}\n验收清单\n${item.criteria.map(c => "- " + c).join("\n")}`,
  ).join("\n\n") : undefined;
}
export function RetainedCoordinationDraft({ text, resumable = false }: { text: string; resumable?: boolean }) {
  return <section className="goal-summary" aria-label="尚未采用的协调建议">
    <h3>其余建议 · {resumable ? "可载入下一轮协调" : "仅供查看和复制"}</h3>
    <p>本次已采用一项，原协调回执不可再用于采用其余建议。保留各项最近编辑的标题、要求和验收清单。负责人、执行范围、步骤及依赖需重新选择。</p>
    <p>{resumable ? "在下方直接载入下一轮输入，无需复制。请按当前成员和版本重新协调并逐项批准，可能再次计费。不会自动提交或发送。" : "请全选复制后，在下一轮输入中带回需要的内容，按当前成员和版本重新协调并逐项批准，可能再次计费。不会自动提交或发送。"}</p>
    <textarea aria-label="复制其余协调建议" readOnly rows={12} value={text} onFocus={event => event.currentTarget.select()} />
    <p>{resumable ? "关闭前可加密保存，回原目标的协调入口恢复。仅保留文字，原采用票据和批准不能恢复。" : "仅在本窗口保留，关闭、刷新或切换会话后清除，请先复制需要的内容。"}</p>
  </section>;
}
export function coordinationRevision(wo: WorkOrder, proposal: string, input?: string) {
  return { description: wo.description + (input ? "\n\n本人本次要求\n" + input : "") + "\n\n本次协调变更草案\n" + proposal,
    criteria: wo.managed!.criteria.map(c => c.title).join("\n"),
    plan: { steps: wo.plan.map(s => ({ title: s.title, kind: s.managed?.kind ?? "execute" as const,
      dependsOn: s.dependsOn.map(id => wo.plan.findIndex(p => p.id === id)) })),
    criterionRules: wo.managed!.criteria.map(c => c.rule ?? {}) } };
}
export function CoordinationDraft({ answer, source, orders, d, done, edits }: {
  answer: GoalCoordinationAnswer; source: GoalCoordinationRequest; orders: WorkOrder[]; d: Directory;
  done: CoordinationDone; edits?: CoordinationEdits;
}) {
  const draft = answer.draft;
  if (!draft) return null;
  if (draft.kind === "extend") return <section className="goal-summary">
    <h3>可编辑的追加草案</h3>
    <p>每次只采用一项。采用后，其余建议可载入下一轮或加密保存，需按当前版本重新协调。采用回执三分钟内有效。</p>
    {draft.additions.map((item, index) => <details className="fold" key={index}>
      <summary>{item.title}</summary>
      <GoalTransfer d={d} orders={orders} origin={source.origin} request={item.description}
        onTextChange={text => edits?.set(index, text)} initialItem={item} coordination={{ request: source, basis: answer.basis, index }}
        done={id => done("协调追加已登记，仍需本人接单、派发与费用批准。", id,
          remainingCoordinationText(answer, index, edits))} />
    </details>)}
  </section>;
  const wo = orders.find(o => o.id === draft.workOrderId && o.managed?.revision === draft.revision);
  if (!wo) return <p role="alert">原修订对象或版本已变化，请重新协调。</p>;
  return <CoordinationRevision key={source.commandId} wo={wo} orders={orders} proposal={draft.proposal}
    reason={draft.reason} source={source} basis={answer.basis} done={done} />;
}
export function CoordinationRevision({ wo, orders, proposal, reason, source, basis, done }: {
  wo: WorkOrder; orders: WorkOrder[]; proposal: string; reason: string; source: GoalCoordinationRequest;
  basis: string; done: (message: string, id?: string) => void;
}) {
  const m = wo.managed!;
  const initial = coordinationRevision(wo, proposal, source.prompt);
  const [description, setDescription] = useState(initial.description);
  const [criteria, setCriteria] = useState(initial.criteria);
  const [plan, setPlan] = useState<PlanDraft>(initial.plan);
  const [confirm, setConfirm] = useState("");
  const payload = { workOrderId: wo.id, revision: m.revision, description, criteria: lines(criteria), ...plan,
    ...(wo.executionPolicy.workflowId && { retireWorkflowId: wo.executionPolicy.workflowId }) };
  const body = { request: source, basis, confirmed: true as const, change: { kind: "revise" as const, payload } };
  const valid = GoalCoordinationAdoption.safeParse({ ...body, commandId: source.commandId }).success;
  const fingerprint = JSON.stringify([body, orders]);
  const affected = dependentOrderIds(orders, wo.id);
  const action = useCommand(() => ({ method: "POST", path: "/goals/coordinate/adopt", body }), {
    reuseUnknownReceipt: true, onSuccess: () => done("协调修订已保存，验收和派发仍需逐项确认。", wo.id),
  });
  return <section className="goal-summary">
    <h3>可编辑的修订草案 · {wo.title}</h3>
    <p className="msg-text">建议原因 · {reason}</p>
    <p>保留原要求、验收规则和步骤供你逐项编辑。采用不会启动执行器；在途操作需先停止，原费用与审批仍沿用任务规则。</p>
    <FormRows>
      <TextAreaRow label="协调修订后的要求" value={description} onChange={setDescription} />
      <TextAreaRow label="协调修订后的验收清单" value={criteria} onChange={value => {
        setPlan({ ...plan, criterionRules: lines(value).map(c => plan.criterionRules?.[lines(criteria).indexOf(c)] ?? {}) });
        setCriteria(value);
      }} />
    </FormRows>
    <PlanFields scope={m.scope} criteria={lines(criteria)} {...plan} change={patch => setPlan({ ...plan, ...patch })} />
    <Button disabled={!valid || action.isPending} onClick={() => setConfirm(fingerprint)}>核对协调改动</Button>
    <ConfirmDialog open={!!confirm} title="确认采用协调修订" confirmLabel="确认采用并保存新版本"
      cancelLabel="返回修改" confirmVariant="primary" pending={action.isPending} error={action.error}
      confirmDisabled={!valid || confirm !== fingerprint} onCancel={() => setConfirm("")}
      onConfirm={() => { if (valid && confirm === fingerprint && !action.isPending) action.mutate(); }}>
      <strong>原要求 · 第 {m.revision} 版</strong>
      <p className="msg-text">{wo.description}{"\n"}{m.criteria.map(c => c.title).join("\n")}</p>
      <strong>采用后 · 第 {m.revision + 1} 版</strong>
      <p className="msg-text">{description}{"\n"}{criteria}</p>
      <PlanSummary {...plan} />
      <p>涉及后续 · {orders.filter(o => o.id !== wo.id && affected.has(o.id)).map(o => o.title).join("、") || "无"}</p>
      <p>保留旧版和费用，清空本项接单与获准摘要，受影响下游须重新核对。不会自动重派、恢复或批准费用。</p>
      {wo.executionPolicy.workflowId && <p>停止使用原分工，已占用次数和原费用保留。重做需另行批准。</p>}
      {confirm !== fingerprint && <p role="alert">任务或编辑内容已变化，请返回重新核对。</p>}
    </ConfirmDialog>
  </section>;
}
