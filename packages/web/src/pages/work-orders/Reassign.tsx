// SPDX-License-Identifier: GPL-3.0-or-later
import { OrderReassign } from "@opendots/contracts";
import { useState } from "react";
import { useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, TextRow } from "../../components/fields.tsx";
import { links, navigate } from "../../lib/router.ts";
import { ItemFields } from "./GoalButton.tsx";
import { LegacyWork } from "./LegacyWork.tsx";
import { PlanSummary } from "./ManagedPlan.tsx";
import { blankItem, executionTarget, replacementPreview, scopeLabel, type Directory } from "./goalDraft.ts";

export function Reassign({ d, currentId, workOrderId, revision, requested, onSaved }: {
  d: Directory; currentId: string; workOrderId: string; revision: number; requested?: string; onSaved?: () => void;
}) {
  const { queryClient } = useServices();
  const matches = d.dots.filter(x => x.id !== currentId && x.role === "specialist" && !x.archivedAt &&
    (x.id === requested || x.name === requested));
  const [draft, setDraft] = useState(blankItem(matches.length === 1 ? matches[0]!.id : ""));
  const [budget, setBudget] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const directory = { ...d, dots: d.dots.filter((x) => x.id !== currentId) };
  const item = replacementPreview(directory, currentId, draft, budget);
  const dot = directory.dots.find((x) => x.id === item?.dotId);
  const signature = JSON.stringify([item, dot?.name, dot?.contextGeneration, dot?.responsibility?.version,
    item && executionTarget(d, item.scope).version]);
  const submit = useCommand((value: NonNullable<typeof item>) => ({
    method: "POST", path: "/work-orders/" + encodeURIComponent(workOrderId) + "/reassign", body: { revision, item: OrderReassign.shape.item.parse(value) },
  }), {
    reuseUnknownReceipt: true,
    onSuccess: (res) => {
      const id = (res.result as { workOrderId?: string } | null)?.workOrderId;
      onSaved?.();
      void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
      void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
      setConfirm(null);
      navigate(id ? links.workOrder(id) : links.workOrders());
    },
  });
  return <details className="fold" open={requested !== undefined}>
    <summary>改派给其他专业 Dot</summary>
    <div className="fold-body goal-summary">
      {requested && matches.length !== 1 && <p className="notice">“{requested}”无法唯一对应一位负责人，请明确选择。</p>}
      <p>请重新填写可转交的内容。新单接替原单在目标中的位置，原权限、对话、记忆和验收记录不转交。</p>
      <ItemFields reassign owner="" d={directory} earlier={[]} item={draft} change={(next) => {
        if (next.scope !== draft.scope) setBudget("");
        setDraft(next);
      }} />
      <FormRows><TextRow label="新单预算（美元）" hint="可选，填写正数。留空不设置单独预算。" value={budget} onChange={setBudget} /></FormRows>
      <Button disabled={!item} onClick={() => { submit.reset(); setConfirm(signature); }}>核对改派</Button>
      <ConfirmDialog open={!!confirm} title="改派并保留原单记录" confirmLabel="确认改派" confirmVariant="primary" pending={submit.isPending}
        error={submit.error} confirmDisabled={!item || confirm !== signature} onCancel={() => setConfirm(null)}
        onConfirm={() => { if (item && signature === confirm) submit.mutate(item); }}>
        {item && <div className="goal-summary">
          <strong>{item.title} · {dot?.name} · {item.dotId}</strong>
          <LegacyWork items={[item]} />
          <p>{scopeLabel(d, item.scope)}</p>
          <p className="msg-text">{item.description}</p>
          <ul>{item.criteria.map((x) => <li key={x}>{x}</li>)}</ul>
          <PlanSummary steps={item.steps} criterionRules={item.criterionRules} />
          <p>{item.budgetUsd ? "新单预算 $" + item.budgetUsd : "不设单独预算"}</p>
        </div>}
        {confirm !== signature && <p role="alert">范围或负责人已变更，请重新核对。</p>}
      </ConfirmDialog>
    </div>
  </details>;
}
