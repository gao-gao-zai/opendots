// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { goalReport, goalSummary, type ManagedOrder, type WorkOrder } from "@opendots/contracts";
import { links } from "../../lib/router.ts";
import { useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { WORK_ORDER_DONE } from "../../lib/status.ts";
import { createStore, useStore } from "../../lib/store.ts";

const labels = { completed: "全部完成", canceled: "全部取消", partial: "部分完成", paused: "已暂停", blocked: "受阻", working: "办理中" };
const buttons = { pause: "暂停整个目标", resume: "恢复整个目标", cancel: "停止整个目标" };
type Action = keyof typeof buttons;
const inert = createStore({ state: "live" as const });

export function useGoalDisconnected() {
  const { live } = useServices();
  return useStore(live.status ?? inert).state !== "live";
}

export function GoalControls({ m, items, compact }: { m: ManagedOrder; items: WorkOrder[]; compact: boolean }) {
  const { queryClient } = useServices();
  const stale = useGoalDisconnected();
  const ids = m.members ?? [];
  const key = m.goalId;
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
    for (const id of ids) void queryClient.invalidateQueries({ queryKey: qk.workOrder(id) });
  };
  const disconnected = useRef(stale);
  useEffect(() => {
    if (!stale && disconnected.current) refresh();
    disconnected.current = stale;
  }, [stale, refresh]);
  const [confirm, setConfirm] = useState<{ action: Action; versions: string } | null>(null);
  const revisions = items.map((x) => ({ workOrderId: x.id, revision: x.managed!.revision })).sort((a, b) => a.workOrderId.localeCompare(b.workOrderId));
  const versions = JSON.stringify(revisions);
  const command = useCommand((action: Action) => ({
    method: "POST", path: "/goals/" + encodeURIComponent(key) + "/control", body: { action, revisions },
  }), { reuseUnknownReceipt: true, onSuccess: () => { setConfirm(null); refresh(); } });
  const active = items.filter((x) => !WORK_ORDER_DONE.includes(x.status));
  const state = goalSummary(items);
  const report = !compact && items.length > 1 ? goalReport(items) : null;
  const complete = items.length > 0 && ids.length === items.length && ids.every((id) => items.some((o) => o.id === id));
  const changed = !complete || confirm?.versions !== versions;
  return <>
    {stale && <p className="notice" role="status">实时更新中断，当前状态可能已过期。<Button viewOnly size="sm" onClick={refresh}>刷新</Button></p>}
    {items.length > 0 && <p>目标{labels[state.status]} · 已完成 {state.completed}/{state.total} · 失败 {state.failed} · 取消 {state.canceled}</p>}
    {state.unconfirmed > 0 && <p role="status">有 {state.unconfirmed} 项执行结果待核实，请核对原轮次，切勿重复派发。</p>}
    {report && <details className="fold">
      <summary>交付汇总与未完成项</summary>
      <ol className="fold-body">{report.rows.map(row => <li key={row.id}>
        <a className="link" href={links.workOrder(row.id)}>{row.title}</a> · 第 {row.revision} 版 · {row.status}
        <p>通过 {row.passed}/{row.total} · {row.checks ? "关联平台检查 " + row.checks + " 次" : "无关联的通过检查"}</p>
        {!!row.notApplicable.length && <p>不适用　{row.notApplicable.join("、")}</p>}
        {!!row.failed.length && <p>未通过　{row.failed.join("、")}</p>}
        {!!row.unchecked.length && <p>未验收　{row.unchecked.join("、")}</p>}
      </li>)}</ol>
    </details>}
    {complete && active.length > 0 && !compact && items.length > 1 && <div className="goal-actions">
      {(["pause", "resume", "cancel"] as const).map((action) => {
        if (action === "pause" && !active.some((x) => !x.managed!.paused)) return null;
        if (action === "resume" && !active.some((x) => x.managed!.paused && !x.managed!.blockedBy)) return null;
        return <Button key={action} disabled={command.isPending || (stale && action === "resume")} onClick={() => {
          command.reset();
          if (action === "pause") command.mutate(action, { onError: refresh });
          else setConfirm({ action, versions });
        }}>{buttons[action]}</Button>;
      })}
    </div>}
    {!confirm && <ErrorBox error={command.error} />}
    <ConfirmDialog open={!!confirm} title={m.goalTitle} confirmLabel={confirm ? buttons[confirm.action] : "确认"}
      confirmVariant={confirm?.action === "cancel" ? "danger" : "primary"} pending={command.isPending} error={command.error}
      confirmDisabled={changed || (stale && confirm?.action === "resume")} onCancel={() => setConfirm(null)}
      onConfirm={() => { if (confirm && !changed) command.mutate(confirm.action, { onError: refresh }); }}>
      <p>{confirm?.action === "cancel" ? "取消所有未结束的任务单，保留已验收结果。已发生的操作无法撤销。" : "恢复尚未结束的暂停项。分享失效的任务仍需先修订。不会自动重派执行器。"}</p>
      {active.map((o) => <p key={o.id}>{o.title} · 第 {o.managed!.revision} 版</p>)}
      {changed && <p role="alert">版本发生变化，请返回重新核对。</p>}
    </ConfirmDialog>
  </>;
}
