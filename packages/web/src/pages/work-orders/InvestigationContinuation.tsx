// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { investigationContinuation, OrderControl, taskInvestigation, type CoordinationEvidence, type WorkOrder } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, PickRow, TextAreaRow } from "../../components/fields.tsx";
import { PlanSummary } from "./ManagedPlan.tsx";

/** Facts are deliberately kept separate from the freely editable worksheet. Neither is approval. */
export function InvestigationContinuation({ order, evidence, disconnected }: {
  order: WorkOrder; evidence?: CoordinationEvidence; disconnected: boolean;
}) {
  const worksheet = taskInvestigation(order, evidence);
  const { queryClient } = useServices();
  const [source, setSource] = useState(worksheet?.sourceFingerprint);
  const [fact, setFact] = useState("");
  const [reference, setReference] = useState("");
  const [action, setAction] = useState("");
  const [unknowns, setUnknowns] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [constraintsReviewed, setConstraintsReviewed] = useState(false);
  const [costsReviewed, setCostsReviewed] = useState(false);
  const [preview, setPreview] = useState<ReturnType<typeof investigationContinuation>>(null);
  const [confirm, setConfirm] = useState("");
  const mutation = useCommand((body: Record<string, unknown>) => ({ method: "POST",
    path: "/work-orders/" + encodeURIComponent(order.id) + "/control", body }), { reuseUnknownReceipt: true,
    onSuccess: () => {
      setPreview(null); setConfirm("");
      void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
      void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
    } });
  if (!worksheet) return null;
  const stale = source !== worksheet.sourceFingerprint;
  const blocked = disconnected || stale;
  const draft = investigationContinuation(order, evidence, { sourceFingerprint: source, fact, evidence: reference,
    action, unknowns, confirmed, constraintsReviewed, costsReviewed });
  const unchanged = !!draft && JSON.stringify(preview) === JSON.stringify(draft);
  const parsed = preview && OrderControl.safeParse({ action: "revise", ...preview });
  const valid = !blocked && unchanged && !!parsed?.success;
  const stamp = JSON.stringify(preview);
  return <section className="goal-summary" aria-label="本人确认新事实后的最小接续">
    <h4>由调查新事实生成最小接续草案</h4>
    <p>填写能区分原因的新事实和可回看的依据，核对原限制与费用后生成预览。只修订原单，不调用模型、不重试、不派发、不批准新增费用。</p>
    {stale && <p role="alert">调查依据、要求、预算或策略已变化，旧填写与预览不能继续使用；请重新核对。</p>}
    <FormRows>
      <TextAreaRow label="本人核实的新事实及排除的解释" value={fact} onChange={setFact} />
      <TextAreaRow label="依据编号、位置及核对结果" value={reference} onChange={setReference} />
      <TextAreaRow label="拟申请的最小接续动作" value={action} onChange={setAction} />
      <TextAreaRow label="仍未知的结果、费用与阻塞（无则明确填无）" value={unknowns} onChange={setUnknowns} />
      <PickRow label="本人已核对以上新事实与依据，能区分原失败原因" checked={confirmed} onChange={setConfirmed} />
      <PickRow label="本人已核对原要求、禁止事项与旧版差异，原限制继续有效" checked={constraintsReviewed} onChange={setConstraintsReviewed} />
      <PickRow label="本人已核对原轮次费用与剩余额度，未知费用未视作零" checked={costsReviewed} onChange={setCostsReviewed} />
    </FormRows>
    <Button viewOnly disabled={blocked || !draft || mutation.isPending} onClick={() => { setPreview(draft); setConfirm(""); }}>生成带依据的最小接续预览</Button>
    <Button viewOnly disabled={disconnected || mutation.isPending} onClick={() => {
      setSource(worksheet.sourceFingerprint); setFact(""); setReference(""); setAction(""); setUnknowns("");
      setConfirmed(false); setConstraintsReviewed(false); setCostsReviewed(false); setPreview(null); setConfirm("");
    }}>重新核对新事实</Button>
    {!draft && !blocked && <p>需填全材料并逐项确认。未知原执行、来源冲突或在途步骤须先到原任务核实；专用分工沿用原入口。</p>}
    {preview && <>
      <h4>接续修订预览 · 第 {preview.revision + 1} 版</h4>
      <p className="msg-text">{preview.description}</p>
      <ol>{preview.criteria.map((title, i) => <li key={i}>{title}</li>)}</ol>
      <PlanSummary steps={preview.steps} criterionRules={preview.criterionRules} />
      <p>原要求、全部验收规则和原步骤保持原序。仅新增上方事实与最小动作要求。</p>
      {!unchanged && <p role="alert">填写或依据已变化，请重新生成预览。</p>}
      {parsed && !parsed.success && <p role="alert">草案长度或原步骤不能直接保存，请回原任务手动修订，原要求不能被截断。</p>}
      <Button disabled={!valid || mutation.isPending} onClick={() => setConfirm(stamp)}>核对接续修订</Button>
    </>}
    <ConfirmDialog open={!!confirm} title="确认保存接续修订" confirmLabel="保存新版本，另行确认执行"
      cancelLabel="返回核对" confirmVariant="primary" pending={mutation.isPending} error={mutation.error}
      confirmDisabled={!valid || confirm !== stamp} onCancel={() => setConfirm("")} onConfirm={() => {
        if (!valid || !parsed?.success || confirm !== stamp || mutation.isPending) return;
        const { workOrderId: _id, ...body } = parsed.data;
        mutation.mutate(body);
      }}>
      <strong>原要求 · 第 {order.managed!.revision} 版</strong>
      <p className="msg-text">{order.description}</p>
      <strong>采用后 · 第 {order.managed!.revision + 1} 版</strong>
      <p className="msg-text">{preview?.description}</p>
      <p>保存会清空本项接单与获准摘要，并让旧验收失效。原费用保留。不会自动恢复、派发、重试或计费；执行和新增费用仍另行核对批准。</p>
    </ConfirmDialog>
  </section>;
}
