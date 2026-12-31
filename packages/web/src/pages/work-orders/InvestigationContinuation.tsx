// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from "react";
import { createFailureDraft, failureDraftCurrent, failureFactsProblem, failureRevisionDraft, taskFailureReview,
  OrderControl, type CoordinationEvidence, type WorkOrder } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, PickRow, TextAreaRow } from "../../components/fields.tsx";
import { links } from "../../lib/router.ts";
import { PlanSummary } from "./ManagedPlan.tsx";

/** Rebuilt from source records. No model turn, execution grant or report forwarding is created here. */
export function InvestigationContinuation({ order, evidence, disconnected }: {
  order: WorkOrder; evidence?: CoordinationEvidence; disconnected: boolean;
}) {
  const review = taskFailureReview(order, evidence);
  const { queryClient } = useServices();
  const [material, setMaterial] = useState(() => review ? createFailureDraft(review, Date.now()) : null);
  const [expired, setExpired] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [constraintsReviewed, setConstraintsReviewed] = useState(false);
  const [costsReviewed, setCostsReviewed] = useState(false);
  const [preview, setPreview] = useState<ReturnType<typeof failureRevisionDraft>>(null);
  const [confirm, setConfirm] = useState("");
  const [takingOver, setTakingOver] = useState(false);
  const mutation = useCommand((body: Record<string, unknown>) => ({ method: "POST",
    path: "/work-orders/" + encodeURIComponent(order.id) + "/control", body }), { reuseUnknownReceipt: true,
    onSuccess: () => {
      setPreview(null); setConfirm(""); setTakingOver(false);
      void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
      void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
    } });
  // A failure may arrive via live updates after the user has opened a healthy
  // order. Only initialize the first draft. Later evidence must stale, never
  // replace, any edits on this revision.
  useEffect(() => {
    if (review && !material) setMaterial(createFailureDraft(review, Date.now()));
  }, [review, material]);
  useEffect(() => {
    setExpired(false);
    if (!material) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, material.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [material]);
  if (!review || !material) return null;
  const current = () => !expired && failureDraftCurrent(material, review, Date.now());
  const stale = !current(), blocked = disconnected || stale;
  const draft = failureRevisionDraft(order, evidence, material, confirmed, constraintsReviewed, costsReviewed, Date.now());
  const unchanged = !!draft && JSON.stringify(preview) === JSON.stringify(draft);
  const parsed = preview && OrderControl.safeParse({ action: "revise", ...preview });
  const valid = !blocked && unchanged && !!parsed?.success;
  const stamp = JSON.stringify(preview);
  const factsProblem = failureFactsProblem(order, review, material.fact, material.evidence);
  const edit = (field: "fact" | "evidence" | "action" | "unknowns", value: string) => {
    setMaterial({ ...material, [field]: value }); setConfirmed(false); setPreview(null); setConfirm("");
  };
  const reset = () => {
    setMaterial(createFailureDraft(review, Date.now())); setExpired(false); setConfirmed(false);
    setConstraintsReviewed(false); setCostsReviewed(false); setPreview(null); setConfirm(""); setTakingOver(false);
  };
  return <section className="goal-summary" aria-label="失败事实与最小修订草案">
    <h4>失败事实、修订草案与新增费用</h4>
    <p>平台已整理本版事实和最小动作建议。根因仍待核实时保留未知；可直接核对，也可补充事实，无需先填写整份调查报告。</p>
    {review.stopReasons.map(reason => <p role="status" key={reason}>{reason}</p>)}
    <p>{review.additionalCost}</p>
    {review.costRows.map(row => <p key={row.turnId}>原轮次 {row.turnId} · 已知费用 {row.knownUsd === null ? "未知" : row.knownUsd + " 美元"} · {row.complete ? "计量完整" : "待对账"}</p>)}
    {!review.costRows.length && <p>未读到本版执行费用。已有账单仍以原任务的费用核对区为准，未读到不代表免费。</p>}
    {stale && <p role="alert">草稿已过期，或调查依据、任务、要求、预算及返工状态已变化。旧填写和预览不能提交；请重新核对。</p>}
    <FormRows>
      <TextAreaRow label="本人核实的新事实及排除的解释" value={material.fact} onChange={value => edit("fact", value)} />
      <TextAreaRow label="依据编号、位置及核对结果" value={material.evidence} onChange={value => edit("evidence", value)} />
      <TextAreaRow label="拟申请的最小接续动作" value={material.action} onChange={value => edit("action", value)} />
      <TextAreaRow label="仍未知的结果、费用与阻塞（无则明确填无）" value={material.unknowns} onChange={value => edit("unknowns", value)} />
      <PickRow label="本人已核对以上新事实与依据，能区分原失败原因" checked={confirmed} onChange={setConfirmed} />
      <PickRow label="本人已核对原要求、禁止事项与旧版差异，原限制继续有效" checked={constraintsReviewed} onChange={setConstraintsReviewed} />
      <PickRow label="本人已核对原轮次费用与剩余额度，未知费用未视作零" checked={costsReviewed} onChange={setCostsReviewed} />
    </FormRows>
    {factsProblem && <p role="status">{factsProblem}</p>}
    <Button viewOnly disabled={blocked || !draft || mutation.isPending} onClick={() => {
      if (!current()) { setExpired(true); return; }
      setPreview(draft); setConfirm("");
    }}>生成带依据的最小接续预览</Button>
    <Button viewOnly disabled={disconnected || mutation.isPending} onClick={reset}>按当前事实重新核对</Button>
    <p>只修订原单，不调用模型、不重试、不派发、不批准新增费用。未知原执行、来源冲突、在途步骤和专用分工须先到原任务核实。</p>
    <a className="link" href={links.workOrder(order.id)}>打开原任务的执行记录、检查与费用核对</a>
    {!order.managed!.paused && <Button disabled={disconnected || stale || mutation.isPending} onClick={() => setTakingOver(true)}>仅保留分析，由本人接管</Button>}
    {order.managed!.paused && <p>本项已暂停。分析和原失败记录保留，不会因此标记修复完成或再次派发。</p>}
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
        if (!valid || !parsed?.success || confirm !== stamp || mutation.isPending || !current()) return;
        const { workOrderId: _id, ...body } = parsed.data;
        mutation.mutate(body);
      }}>
      <strong>原要求 · 第 {order.managed!.revision} 版</strong>
      <p className="msg-text">{order.description}</p>
      <strong>采用后 · 第 {order.managed!.revision + 1} 版</strong>
      <p className="msg-text">{preview?.description}</p>
      <p>保存会清空本项接单与获准摘要，并让旧验收失效。原费用保留。不会自动恢复、派发、重试或计费；执行和新增费用仍另行核对批准。</p>
    </ConfirmDialog>
    <ConfirmDialog open={takingOver} title="本人接管并停止本项后续" confirmLabel="暂停本项，保留分析"
      confirmVariant="primary" pending={mutation.isPending} error={mutation.error}
      confirmDisabled={blocked || !!order.managed!.paused} onCancel={() => setTakingOver(false)} onConfirm={() => {
        if (disconnected || !current() || order.managed!.paused || mutation.isPending) return;
        mutation.mutate({ action: "pause", revision: order.managed!.revision });
      }}>
      <p>暂停本项并撤销尚未发出的旧版推进。已发生的执行和费用仍需核实。原失败记录和分析依据保留，不会把修复标为完成，也不会合并或发布。</p>
      <p>本页补充文字仍是未保存草稿；如需长期保存，请在原任务本人修订中单独核对。其他独立项继续按原授权处理。</p>
    </ConfirmDialog>
  </section>;
}
