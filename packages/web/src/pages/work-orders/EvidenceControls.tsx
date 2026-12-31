// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { evidenceControlFingerprint, evidenceUnavailable, type WorkOrder } from "@opendots/contracts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";

type Criterion = NonNullable<WorkOrder["managed"]>["criteria"][number];
export function EvidenceControls({ order, criterion, disconnected, pending, send }: {
  order: WorkOrder; criterion: Criterion; disconnected: boolean; pending: boolean; send: (body: Record<string, unknown>) => void;
}) {
  const [preview, setPreview] = useState<{ action: "clear_evidence" | "expire_evidence"; fingerprint: string } | null>(null);
  if (!criterion.reviewedAt || !criterion.source || evidenceUnavailable(criterion) || order.managed?.supersededBy) return null;
  const fingerprint = evidenceControlFingerprint(order, criterion.id);
  const stale = !fingerprint || fingerprint !== preview?.fingerprint;
  return <details className="fold">
    <summary>核对证据引用与有效性</summary>
    <div className="fold-body goal-summary">
      <p>原验收判定保留。清除或标记过期后，本项不再用于新验收、交接和交付，依赖项会暂停并要求重新核对。</p>
      <Button disabled={disconnected || pending || !fingerprint} onClick={() => fingerprint && setPreview({ action: "expire_evidence", fingerprint })}>标记证据过期</Button>
      <Button variant="danger" disabled={disconnected || pending || !fingerprint} onClick={() => fingerprint && setPreview({ action: "clear_evidence", fingerprint })}>清除当前证据引用</Button>
      <ConfirmDialog open={!!preview} title={preview?.action === "clear_evidence" ? "清除当前证据引用" : "标记证据过期"}
        confirmLabel={preview?.action === "clear_evidence" ? "确认清除引用并暂停依赖项" : "确认过期并暂停依赖项"}
        confirmVariant="danger" pending={pending} confirmDisabled={disconnected || stale} onCancel={() => setPreview(null)} onConfirm={() => {
          if (!preview || stale || disconnected) return;
          send({ action: preview.action, revision: order.managed!.revision, criterionId: criterion.id, expectedFingerprint: preview.fingerprint, confirmed: true });
          setPreview(null);
        }}>
        <p>{criterion.title} · 第 {order.managed?.revision} 版</p>
        <p>撤下本版摘要和当前可用引用，停止受影响的后续执行。已发出的内容无法收回；请在原 Agent 核实停止结果。</p>
        <p>原判定与审计记录保留。清除当前引用不代表彻底擦除历史正文；敏感资料擦除仍须使用原清除流程。</p>
        {stale && <p role="alert">来源或引用状态已变化，请重新预览。</p>}
      </ConfirmDialog>
    </div>
  </details>;
}
