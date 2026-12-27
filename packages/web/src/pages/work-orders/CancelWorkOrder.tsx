// SPDX-License-Identifier: GPL-3.0-or-later
// 取消任务单：抽屉和详情页的"…"菜单里的红字一项，点了先弹确认框，框里可以写理由（会告诉办理的 Dot 和下单的总 Dot）。
import { useState } from "react";
import { goalReport, type WorkOrder } from "@opendots/contracts";
import { useGoalWorkOrders } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { controlPreview, goalVersion } from "../dots/goalIntent.ts";
import { useDirectory } from "./GoalButton.tsx";
import { scopeLabel } from "./goalDraft.ts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import type { MenuEntry } from "../../components/Menu.tsx";
import { WORK_ORDER_DONE } from "../../lib/status.ts";

/** "…"菜单里的那一项：已结束的单子里是禁用的。 */
export function cancelMenuItem(wo: WorkOrder, open: () => void): MenuEntry {
  const done = WORK_ORDER_DONE.includes(wo.status);
  return { label: "取消任务单", icon: "x", danger: !done, disabled: done, title: done ? "已经结束的任务单不能取消" : undefined, onSelect: open };
}

type DialogProps = { wo: WorkOrder; num?: number; open: boolean; onClose: () => void };

export function CancelWorkOrderDialog(props: DialogProps) {
  if (!props.wo.managed) return <OrdinaryCancel {...props} />;
  return props.open ? <ManagedCancel wo={props.wo} onClose={props.onClose} /> : null;
}

function ManagedCancel({ wo, onClose }: Pick<DialogProps, "wo" | "onClose">) {
  const orders = useGoalWorkOrders(wo.managed!.goalId);
  const group = (orders.data?.items ?? []).filter(o => o.managed?.goalId === wo.managed!.goalId && !o.managed!.supersededBy);
  const target = group.find(o => o.id === wo.id);
  if (orders.isPending) {
    return <ConfirmDialog open title="核对取消范围" confirmLabel="取消任务单" cancelLabel="返回" confirmDisabled
      error={orders.error} onConfirm={() => {}} onCancel={onClose}>
      <p>正在读取关联任务…</p>
    </ConfirmDialog>;
  }
  const valid = !orders.error && !!target && target.managed!.revision === wo.managed!.revision && !!goalReport(group);
  return <ConfirmManagedCancel wo={wo} group={group} valid={valid} onClose={onClose} />;
}

function ConfirmManagedCancel({ wo, group, valid, onClose }: Pick<DialogProps, "wo" | "onClose"> & { group: WorkOrder[]; valid: boolean }) {
  const d = useDirectory();
  const { queryClient } = useServices();
  const [snapshot] = useState(() => ({
    id: wo.id, valid, version: goalVersion(group), ...controlPreview(group, wo, { action: "cancel", whole: false }),
  }));
  const changed = !valid || !snapshot.valid || snapshot.id !== wo.id ||
    snapshot.version !== goalVersion(group) || WORK_ORDER_DONE.includes(wo.status);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
    void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
  };
  const [reason, setReason] = useState("");
  const action = useCommand(() => ({ ...snapshot.spec, body: { ...snapshot.spec.body, reason: reason.trim() || undefined } }), { reuseUnknownReceipt: true, onSuccess: () => { refresh(); onClose(); } });
  return <ConfirmDialog open title="取消任务及其后续依赖？" confirmLabel="取消任务单" cancelLabel="不取消"
    pending={action.isPending} error={action.error} confirmDisabled={changed}
    onConfirm={() => { if (!changed && !action.isPending) action.mutate(undefined, { onError: refresh }); }}
    onCancel={() => { if (!action.isPending) onClose(); }}>
    <p>停止以下未结束的任务和相关执行。保留历史、验收结果及费用，已发出的操作需核对回执。</p>
    <label className="field"><span>取消理由（可选，仅记录在所选任务）</span>
      <textarea rows={2} maxLength={500} disabled={action.isPending} value={reason} onChange={e => setReason(e.target.value)} />
    </label>
    {snapshot.affected.map(o => <section className="goal-summary" key={o.id}>
      <strong>{o.title} · {o.id} · 第 {o.managed!.revision} 版</strong>
      <p>{scopeLabel(d, o.managed!.scope)} · {o.dotId}</p>
      {o.managed!.agentId && <p>执行记录 · {o.managed!.agentId}</p>}
    </section>)}
    {changed && <p role="alert">计划或状态已变化，请关闭后重新核对。</p>}
  </ConfirmDialog>;
}

function OrdinaryCancel({ wo, num, open, onClose }: DialogProps) {
  const [reason, setReason] = useState("");
  const cancel = useCommand(() => commands.workOrderCancel(wo.id, reason.trim()), {
    invalidate: () => [qk.workOrder(wo.id), qk.workOrders({})],
    onSuccess: () => {
      setReason("");
      onClose();
    },
  });
  return (
    <ConfirmDialog
      open={open}
      title={num !== undefined ? `取消任务单 #${num}？` : "取消这张任务单？"}
      confirmLabel="取消任务单"
      cancelLabel="不取消"
      pending={cancel.isPending}
      error={cancel.error}
      onConfirm={() => cancel.mutate()}
      onCancel={() => {
        cancel.reset();
        onClose();
      }}
    >
      <p>「{wo.title}」取消后不能恢复。名下的 Agent 收尾后归档，挂着的信息搜集任务会停下。</p>
      <label className="field">
        <span>理由（可选，会告诉办理的 Dot{wo.issuerDotId ? "和下单的总 Dot" : ""}）</span>
        <textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
    </ConfirmDialog>
  );
}
