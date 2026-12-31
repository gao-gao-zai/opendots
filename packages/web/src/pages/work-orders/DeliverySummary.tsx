// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { approvedDeliverySummary, deliverySummaryFingerprint, minimumDeliveryDraft, OrderControl, type CoordinationEvidence, type Dot, type ManagedContextView, type WorkOrder } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { TextAreaRow } from "../../components/fields.tsx";
import { ErrorBox } from "../../components/ui.tsx";

export function summaryPreview(order: WorkOrder, owner: Dot, chief: Dot, view: ManagedContextView | undefined,
  text: string, evidence?: CoordinationEvidence) {
  const m = order.managed, fingerprint = deliverySummaryFingerprint(order, evidence);
  if (!m || !view || !fingerprint || view.dotId !== owner.id || view.workOrderId !== order.id ||
      view.revision !== m.revision || view.goalId !== m.goalId || view.generation !== (owner.contextGeneration ?? 1) ||
      m.coordination?.coordinatorId !== chief.id || chief.role !== "chief" || chief.archivedAt || chief.rotating || chief.compacting) return;
  const parsed = OrderControl.safeParse({ action: "approve_summary", workOrderId: order.id, revision: m.revision,
    sourceSessionId: view.sessionId, sourceGeneration: view.generation, coordinatorId: chief.id,
    coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: chief.contextGeneration ?? 1,
    expectedVersion: m.deliverySummaryVersion ?? 0, sourceFingerprint: fingerprint, summary: text, confirmed: true });
  return parsed.success && parsed.data.action === "approve_summary" ? parsed.data : undefined;
}

/** Separate consent; neither a model completion nor opening the evidence panel grants disclosure. */
export function DeliverySummary({ order, owner, chief, evidence, disconnected, pending, send }: {
  order: WorkOrder; owner: Dot; chief: Dot; evidence?: CoordinationEvidence; disconnected: boolean; pending: boolean;
  send: (body: Record<string, unknown>) => void;
}) {
  const [open, setOpen] = useState(false), [text, setText] = useState(() => minimumDeliveryDraft(order) ?? "");
  const sourceDraft = minimumDeliveryDraft(order);
  const [preview, setPreview] = useState<NonNullable<ReturnType<typeof summaryPreview>> | null>(null);
  const { api } = useServices(), m = order.managed!;
  useEffect(() => { setText(sourceDraft ?? ""); setPreview(null); }, [sourceDraft]);
  const context = useQuery({ queryKey: ["managed-context", owner.id, owner.contextGeneration ?? 1, order.id, m.revision],
    queryFn: () => api.get<ManagedContextView>("/dots/" + encodeURIComponent(owner.id) + "/managed-context", { workOrderId: order.id, revision: m.revision }),
    enabled: open && !disconnected, gcTime: 0, retry: false, refetchInterval: open && !disconnected ? 5000 : false });
  const view = !context.error && !disconnected ? context.data : undefined;
  const proposal = summaryPreview(order, owner, chief, view, text, evidence);
  const current = view && approvedDeliverySummary(order, { sourceSessionId: view.sessionId, sourceGeneration: view.generation,
    coordinatorId: chief.id, coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: chief.contextGeneration ?? 1 }, evidence);
  const stale = !preview || JSON.stringify(proposal) !== JSON.stringify(preview);
  return <details className="fold" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>最小交付摘要 · 单独确认披露</summary>
    {open && <div className="fold-body goal-summary">
      <p>已从来源端本版结构化验收状态起草成果与待核对项。你可删改或放弃，最多 1000 字。未复制原报告、证据正文或聊天。</p>
      <p>确认后，仅本单专业 Dot 和指定总 Dot 的本代次会话可在本人主动请求时读取。不会新增模型轮次、派发或付费许可。来源、修订、授权变化及清除后摘要失效。</p>
      <p>指定总 Dot · {chief.name} · 本单第 {m.revision} 版</p>
      {current ? <p className="msg-text">当前获准摘要 · {current}</p> : <p>当前没有有效的获准摘要；只显示任务状态和原验收。</p>}
      <ErrorBox error={context.error} />
      <TextAreaRow label="可披露的成果与限制" value={text} onChange={setText} />
      <Button disabled={pending || disconnected || !minimumDeliveryDraft(order)} onClick={() => { setText(minimumDeliveryDraft(order) ?? ""); setPreview(null); }}>重新载入来源草稿</Button>
      <Button disabled={pending || !text} onClick={() => { setText(""); setPreview(null); }}>放弃未批准草稿</Button>
      <Button disabled={pending || disconnected || !proposal} onClick={() => proposal && setPreview(proposal)}>预览并确认受众</Button>
      {m.deliverySummary && <Button variant="danger" disabled={pending || disconnected} onClick={() => send({
        action: "revoke_summary", revision: m.revision, expectedVersion: m.deliverySummaryVersion,
      })}>撤销摘要读取许可</Button>}
      <ConfirmDialog open={!!preview} title="确认最小交付摘要及受众" confirmLabel="同意本代次读取摘要" confirmVariant="primary"
        pending={pending} confirmDisabled={disconnected || stale} onCancel={() => setPreview(null)} onConfirm={() => {
          if (!preview || stale || disconnected) return;
          const { workOrderId: _id, ...body } = preview; send(body); setPreview(null);
        }}>
        <p className="msg-text">{preview?.summary}</p><p>{owner.name} 的本单隔离会话与 {chief.name} 的本代次协调会话；无其他受众。</p>
        {stale && <p role="alert">摘要、来源或授权已变化，请关闭后重新预览。</p>}
      </ConfirmDialog>
    </div>}
  </details>;
}
