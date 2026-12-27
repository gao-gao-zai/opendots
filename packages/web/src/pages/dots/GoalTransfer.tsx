// SPDX-License-Identifier: GPL-3.0-or-later
import type { CoordinationSource } from "./CoordinationDraft.tsx";
import { useState } from "react";
import { GoalExtend, type GoalOrigin, type WorkOrder } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, PickRow } from "../../components/fields.tsx";
import { links } from "../../lib/router.ts";
import { ItemFields } from "../work-orders/GoalButton.tsx";
import { PlanSummary } from "../work-orders/ManagedPlan.tsx";
import { blankItem, executionTarget, goalPreview, scopeLabel, type Directory } from "../work-orders/goalDraft.ts";

export function GoalTransfer({ d, orders, origin, request, done, initialItem, coordination, onTextChange }: {
  d: Directory; orders: WorkOrder[]; origin: GoalOrigin; request: string; done: (id: string) => void;
  onTextChange?: (text: { title: string; description: string; criteria: string[] }) => void;
  initialItem?: { title: string; description: string; criteria: string[] }; coordination?: CoordinationSource;
}) {
  const { queryClient } = useServices();
  const [item, setItem] = useState({ ...blankItem(), description: initialItem?.description ?? request,
    title: initialItem?.title ?? "", criteria: initialItem?.criteria.join("\n") ?? "" });
  const dependsOn = item.waitFor ?? [];
  const [confirm, setConfirm] = useState("");
  const chief = d.dots.find(x => (!coordination || x.id === coordination.request.origin.dotId) && x.role === "chief" && !x.archivedAt && !x.rotating && ["idle", "running"].includes(x.status));
  const root = orders[0]!.managed!;
  const preview = goalPreview(d, item.title, [item])?.items[0];
  const owner = d.dots.find(x => x.id === preview?.dotId);
  const { dependsOn: _indices, ...details } = preview ?? {};
  const payload = GoalExtend.safeParse({
    goalId: root.goalId, conversation: origin,
    consent: { chiefId: chief?.id, generation: chief?.contextGeneration ?? 1, confirmed: true },
    revisions: orders.map(o => ({ workOrderId: o.id, revision: o.managed!.revision })),
    ownerGeneration: owner?.contextGeneration ?? 1, item: details, dependsOn,
  }).data;
  const fingerprint = JSON.stringify([payload, chief?.name, owner?.name, owner?.responsibility?.version,
    preview && executionTarget(d, preview.scope).version]);
  const submit = useCommand(({ goalId, ...body }: GoalExtend) => ({
    path: coordination ? "/goals/coordinate/adopt" : "/goals/" + encodeURIComponent(goalId) + "/extend", method: "POST",
    body: coordination ? { request: coordination.request, basis: coordination.basis, confirmed: true,
      change: { kind: "extend", index: coordination.index, payload: { goalId, ...body } } } : body,
  }), {
    reuseUnknownReceipt: true,
    onSuccess: res => {
      void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
      void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
      done((res.result as { workOrderId: string }).workOrderId);
    },
  });
  if (!chief) return <p role="status">暂无可用的总 Dot。原任务照常保留，追加事项待安排，未发送材料。
    <a href={links.settings("dots")}>检查 Dot 设置</a></p>;
  if (!root.coordination) return <p>这个目标没有可核对的发起会话，无法跨职责转交。原任务保持不变。</p>;
  if (orders.length >= 16) return <p>已达同一目标 16 项上限，原任务保持不变。</p>;
  return <>
    <p>新事项由总 Dot「{chief.name}」协调，原有 {orders.length} 单保留。请只填写允许交给新负责人的内容，不会附带原会话、报告或记忆。</p>
    <ItemFields item={item} earlier={[]} d={d} owner="" reassign change={next => {
      setItem(next);
      onTextChange?.({ title: next.title, description: next.description, criteria: next.criteria.split("\n") });
    }} />
    <FormRows>{orders.filter(o => !["failed", "rejected", "canceled"].includes(o.status)).map(o =>
      <PickRow key={o.id} label={"等待验收 · " + o.title + " · " + o.id} checked={dependsOn.includes(o.id)}
        onChange={checked => setItem({ ...item, waitFor: checked ? [...dependsOn, o.id] : dependsOn.filter(id => id !== o.id) })} />)}</FormRows>
    <Button disabled={!payload || !owner} onClick={() => { submit.reset(); setConfirm(fingerprint); }}>核对转交内容</Button>
    <ConfirmDialog open={!!confirm} title="同意在原目标追加一项？" pending={submit.isPending}
      confirmLabel="同意转交并追加" cancelLabel="返回修改" confirmVariant="primary"
      onCancel={() => { if (!submit.isPending) setConfirm(""); }} error={submit.error}
      confirmDisabled={!payload || confirm !== fingerprint}
      onConfirm={() => { if (payload && confirm === fingerprint && !submit.isPending) submit.mutate(payload); }}>
      <p>原目标「{root.goalTitle}」 · {root.goalId} · 协调者 {chief.name} · {chief.id}</p>
      {preview && <section className="goal-summary">
        <strong>{preview.title} · {owner?.name} · {owner?.id}</strong>
        <p>{scopeLabel(d, preview.scope)}</p>
        <p className="msg-text">{preview.description}</p>
        <ul>{preview.criteria.map(c => <li key={c}>{c}</li>)}</ul>
        <PlanSummary steps={preview.steps} criterionRules={preview.criterionRules} />
        {dependsOn.map(id => <p key={id}>等待 {orders.find(o => o.id === id)?.title} · {id}，不共享材料</p>)}
        <p>只登记新单，不派发执行器。{root.goalBudgetUsd ? "共用原预算 $" + root.goalBudgetUsd : "沿用 Dot 和平台预算，费用未知"}。</p>
      </section>}
      {confirm !== fingerprint && <p role="alert">候选或范围已变化，请返回重新核对。</p>}
    </ConfirmDialog>
  </>;
}
