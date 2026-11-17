// SPDX-License-Identifier: GPL-3.0-or-later
// 取消任务单：抽屉和详情页的"…"菜单里的红字一项，点了先弹确认框，框里可以写理由（会告诉办理的 Dot 和下单的总 Dot）。
import { useState } from "react";
import type { WorkOrder } from "@opendots/contracts";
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

export function CancelWorkOrderDialog({ wo, num, open, onClose }: { wo: WorkOrder; num?: number; open: boolean; onClose: () => void }) {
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
