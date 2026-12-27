// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { draftItems } from "./GoalDrafts.tsx";
import type { GoalExtend, WorkOrder } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { useWorkOrder } from "../../api/queries.ts";
import { qk } from "../../api/keys.ts";
import { useCommand } from "../../api/commands.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, PickRow } from "../../components/fields.tsx";
import { ItemFields, useDirectory } from "./GoalButton.tsx";
import { clarificationStamp, executionTarget, needsClarification, scopeLabel, type ItemDraft } from "./goalDraft.ts";
import { continuationPreview } from "./goalContinuation.ts";
import { PlanSummary } from "./ManagedPlan.tsx";
import { links } from "../../lib/router.ts";
import { ApiRequestError } from "../../api/client.ts";

/** Remains mounted after the first batch; created entries cannot be edited or sent twice. */
export function GoalContinuation({ title, initialItems, initialCreated, goalId, questions, initialVersion, initialRevisions, close, onSaved }: {
  title: string; initialItems: ItemDraft[]; initialCreated: Record<number, string>; goalId: string;
  initialVersion?: string; initialRevisions?: GoalExtend["revisions"];
  questions: string[]; close: () => void; onSaved?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const d = useDirectory();
  const { api, queryClient } = useServices();
  const [items, setItems] = useState(initialItems);
  const [created, setCreated] = useState(initialCreated);
  const [globalFor, setGlobalFor] = useState("");
  const globalStamp = JSON.stringify([questions, items]);
  const blocked = !!questions.length && globalFor !== globalStamp;
  const [confirmation, setConfirmation] = useState<{ index: number; payload: GoalExtend; stamp: string } | null>(null);
  const [discard, setDiscard] = useState(false);
  const [receiptWarning, setReceiptWarning] = useState(false);
  const root = useWorkOrder(Object.values(created)[0] ?? null);
  const members = root.data?.managed?.members ?? [];
  const reads = useQueries({ queries: members.map(id => ({ queryKey: qk.workOrder(id),
    queryFn: () => api.get<WorkOrder>("/work-orders/" + encodeURIComponent(id), { managed: 1 }) })) });
  const orders = reads.every(q => q.isSuccess) ? reads.map(q => q.data!) : [];
  const [version, setVersion] = useState(initialVersion ?? null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState("");
  const [baseline, setBaseline] = useState(initialRevisions);
  const aligned = !root.error && orders.length > 0 && orders.length === Object.keys(created).length &&
    orders.every(o => o.managed?.goalId === goalId && Object.values(created).includes(o.id) &&
      (!baseline || baseline.some(r => r.workOrderId === o.id && r.revision === o.managed!.revision)));
  async function save() {
    if (!aligned || saving) return;
    setSaving(true); setResult("");
    const draft = { goalId, questions, items: draftItems(items, created),
      revisions: orders.map(o => ({ workOrderId: o.id, revision: o.managed!.revision })) };
    try {
      const saved = await api.post<{ version: string; expires: string }>("/goals/drafts", { action: "save", draft, version });
      setVersion(saved.version);
      setResult("已加密保存点击时的草稿，最晚 " + new Date(saved.expires).toLocaleString() + " 到期。后续修改请重新保存。");
    } catch { setResult("保存未确认，请核对任务版本、草稿列表及长度。为避免覆盖，请先恢复已有草稿。"); }
    finally { setSaving(false); }
  }
  const current = confirmation && aligned ? continuationPreview(d, goalId, items, created, orders, confirmation.index, blocked) : null;
  const stamp = (payload: GoalExtend | null) => JSON.stringify([payload, payload && executionTarget(d, payload.item.scope).version,
    d.dots.map(dot => [dot.id, dot.name, dot.charter, dot.contextGeneration, dot.responsibility?.version, dot.permissionCeiling]),
    orders.map(o => [o.id, o.status, o.managed?.revision, o.managed?.goalBudgetUsd, o.managed?.strictBudget,
      o.managed?.paused, o.managed?.blockedBy, o.managed?.coordination])]);
  const changed = !current || confirmation?.stamp !== stamp(current) || !!d.error || receiptWarning;
  const append = useCommand(({ payload }: { index: number; payload: GoalExtend }) => {
    const { goalId: id, ...body } = payload;
    return { method: "POST", path: "/goals/" + encodeURIComponent(id) + "/extend", body };
  }, { reuseUnknownReceipt: true, onSuccess: (res, sent) => {
    const result = res.result as { goalId?: string; workOrderId?: string } | null;
    if (!result?.workOrderId || result.goalId !== goalId || Object.values(created).includes(result.workOrderId)) {
      setReceiptWarning(true); setConfirmation(null); return;
    }
    setBaseline(undefined); setResult("");
    setCreated(previous => ({ ...previous, [sent.index]: result.workOrderId! }));
    setConfirmation(null);
    void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
    void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
    onSaved?.();
  } });
  const uncertain = append.isError && !(append.error instanceof ApiRequestError && append.error.status >= 400 && append.error.status < 500);
  useEffect(() => { const el = dialog.current!; el.showModal(); return () => el.close(); }, []);
  const pending = items.map((_, i) => i).filter(i => !created[i]);
  useEffect(() => {
    if (!pending.length) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending.length]);
  const requestClose = () => { if (!saving && !append.isPending) { if (pending.length) setDiscard(true); else close(); } };
  return <dialog ref={dialog} className="dialog goal-editor" aria-label="继续原目标" onCancel={e => { e.preventDefault(); requestClose(); }}>
    <h2>继续原目标 · {title}</h2>
    <p>已登记 {Object.keys(created).length} 项，待安排 {pending.length} 项。这里只向同一目标逐项追加，保留原有依赖、禁止事项及共享预算；不会启动执行器。</p>
    <p className="notice">未保存的编辑仅留在本页。加密草稿仅限原主控会话，最长 7 天，退出后失效。不保存审批或澄清确认。每次追加后请重新保存，办完可从草稿列表删除。</p>
    {!!pending.length && <Button disabled={!aligned || saving || receiptWarning || uncertain || append.isPending} onClick={() => void save()}>
      {saving ? "正在保存" : version ? "更新待办草稿" : "加密保存待办草稿"}
    </Button>}
    {result && <p role="status">{result}</p>}
    {!aligned && !!orders.length && <p role="alert">成员或版本待重新核对。请在原目标检查已登记项，待核对前不能追加。</p>}
    {questions.map((q, i) => <p key={i}>全局待澄清 · {q}</p>)}
    {!!questions.length && <FormRows><PickRow label="已在各项要求中补充全局问题的答案" checked={!blocked}
      onChange={on => setGlobalFor(on ? globalStamp : "")} /></FormRows>}
    {items.map((item, i) => {
      if (created[i]) return <p key={i}>原第 {i + 1} 项已登记 · <a href={links.workOrder(created[i]!)} target="_blank" rel="noreferrer">{item.title || title} · {created[i]}</a></p>;
      const payload = continuationPreview(d, goalId, items, created, orders, i, blocked);
      return <section key={i}>
        <h2>原交付项 {i + 1} · 待安排</h2>
        <ItemFields item={item} earlier={[]} d={d} owner="" change={next => setItems(previous => previous.map((x, j) => j === i ?
          { ...next, questions: x.questions, clarifiedFor: x.clarifiedFor, dependsOn: x.dependsOn } : x))} />
        {item.questions?.map((q, j) => <p className="notice" key={j}>本项待澄清 · {q}</p>)}
        {!!item.questions?.length && <FormRows><PickRow label="已在本项要求中补充答案并核对疑问" checked={!needsClarification(item)}
          onChange={on => setItems(previous => previous.map((x, j) => j === i ? { ...x, clarifiedFor: on ? clarificationStamp(x) : undefined } : x))} /></FormRows>}
        {!!item.dependsOn.length && <p>保留原前置项 · {item.dependsOn.map(n => `${n + 1}${created[n] ? " · " + created[n] : " · 尚未建单"}`).join("、")}</p>}
        <Button disabled={!aligned || saving || !payload || !!d.error || receiptWarning || append.isPending} onClick={() => {
          if (payload) { append.reset(); setConfirmation({ index: i, payload, stamp: stamp(payload) }); }
        }}>核对本项并追加到原目标</Button>
        {!payload && <p role="status">等待澄清、原前置项建单或当前目标版本核对。原目标结束、暂停、受阻或改派后不会另建目标，请在原任务核对处理。</p>}
      </section>;
    })}
    {receiptWarning && <p role="alert">追加回执无法完整核对，已停止再次提交。请在任务列表核对原请求，避免重复。</p>}
    <div className="dialog-actions"><Button viewOnly disabled={append.isPending} onClick={requestClose}>{pending.length ? "关闭前核对未办项" : "完成"}</Button></div>
    <ConfirmDialog open={!!confirmation} title="确认追加到原目标？" pending={append.isPending} error={append.error}
      confirmLabel="同意协调并追加本项" confirmVariant="primary" confirmDisabled={changed && !uncertain}
      onCancel={() => { if (!append.isPending && !uncertain) setConfirmation(null); }}
      onConfirm={() => { if (confirmation && (!changed || uncertain) && !append.isPending) append.mutate({ index: confirmation.index, payload: confirmation.payload }); }}>
      {uncertain && <p role="alert">原追加请求结果尚未确认，请再次确认核对同一请求回执。核对前不改动内容或追加其他项，避免重复建单。</p>}
      {confirmation && <>
        <p>原第 {confirmation.index + 1} 项 · {confirmation.payload.item.title} · {goalId}</p>
        <p>{scopeLabel(d, confirmation.payload.item.scope)} · {confirmation.payload.item.dotId}</p>
        <p className="msg-text">{confirmation.payload.item.description}</p>
        <ul>{confirmation.payload.item.criteria.map(c => <li key={c}>{c}</li>)}</ul>
        <PlanSummary steps={confirmation.payload.item.steps} criterionRules={confirmation.payload.item.criterionRules} />
        {confirmation.payload.item.allowMerge && <p>验收后仍需本人另行批准合并，不自动合并或发布。</p>}
        <p>保留依赖 {confirmation.payload.dependsOn.join("、") || "无"}，不共享其他项材料。共用原目标预算{root.data?.managed?.goalBudgetUsd ? " $" + root.data.managed.goalBudgetUsd : "，金额未知"}。
          {root.data?.managed?.strictBudget && "严格限额继续适用。"}只登记本项，接单和派发另行确认。</p>
      </>}
      {changed && <p role="alert">目标、候选或范围发生变化，请返回重新核对。</p>}
    </ConfirmDialog>
    <ConfirmDialog open={discard} title="关闭仍有待安排事项的编辑器？" confirmLabel="舍弃未保存修改并关闭"
      onCancel={() => setDiscard(false)} onConfirm={close}>
      <p>已建单保留。已保存的快照保留至过期，关闭将丢失其余修改。请核对未办项。</p>
      {pending.map(i => <section key={i}><strong>原第 {i + 1} 项 · {items[i]!.title || title}</strong><p className="msg-text">{items[i]!.description}</p>
        <p>验收 · {items[i]!.criteria}</p><p>原依赖 · {items[i]!.dependsOn.map(n => n + 1).join("、") || "无"}</p>
        {items[i]!.questions?.map((q, j) => <p key={j}>待澄清 · {q}</p>)}</section>)}
    </ConfirmDialog>
  </dialog>;
}
