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
export function coordinationRevision(wo: WorkOrder, proposal: string, input?: string) {
  return { description: wo.description + (input ? "\n\n本人本次要求\n" + input : "") + "\n\n本次协调变更草案\n" + proposal,
    criteria: wo.managed!.criteria.map(c => c.title).join("\n"),
    plan: { steps: wo.plan.map(s => ({ title: s.title, kind: s.managed?.kind ?? "execute" as const,
      dependsOn: s.dependsOn.map(id => wo.plan.findIndex(p => p.id === id)) })),
    criterionRules: wo.managed!.criteria.map(c => c.rule ?? {}) } };
}
export function CoordinationDraft({ answer, source, orders, d, done }: {
  answer: GoalCoordinationAnswer; source: GoalCoordinationRequest; orders: WorkOrder[]; d: Directory;
  done: (message: string, id?: string) => void;
}) {
  const draft = answer.draft;
  if (!draft) return null;
  if (draft.kind === "extend") return <section className="goal-summary">
    <h3>可编辑的追加草案</h3>
    <p>每次只采用一项。其余建议保留为草案；成员改变后须重新协调。三分钟内有效。</p>
    {draft.additions.map((item, index) => <details className="fold" key={index}>
      <summary>{item.title}</summary>
      <GoalTransfer d={d} orders={orders} origin={source.origin} request={item.description}
        initialItem={item} coordination={{ request: source, basis: answer.basis, index }}
        done={id => done("协调追加已登记，仍需本人接单、派发与费用批准。", id)} />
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
