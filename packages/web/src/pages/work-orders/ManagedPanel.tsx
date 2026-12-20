// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { ManagedOrder, WorkOrderDetail } from "@opendots/contracts";
import { evidenceCleared, OrderControl, OrderDispatch, OrderReview } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useWorkOrders } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ManagedSettlement } from "./ManagedSettlement.tsx";
import { FormRows, TextRow, SelectRow, TextAreaRow } from "../../components/fields.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE } from "../../lib/status.ts";
import { AttemptEvidence, ProofReferences, useAttemptEvidence } from "./AcceptanceChecks.tsx";
import { Reassign } from "./Reassign.tsx";
import { DeliveryInputs } from "./DeliveryInputs.tsx";
import { GoalControls, useGoalDisconnected } from "./GoalControls.tsx";
import { ManagedConversation } from "./ManagedConversation.tsx";
import { useDirectory } from "./GoalButton.tsx";
import { candidateProblem, executionTarget, executors, lines, scopeLabel, type Directory } from "./goalDraft.ts";
import { DayTime, DotChip } from "./WorkOrderBits.tsx";

type Criterion = ManagedOrder["criteria"][number];
type Props = { wo: WorkOrderDetail; m: ManagedOrder };

const verdict = { pending: "待验收", passed: "已通过", failed: "未通过", na: "不适用" };

function useManagedAction(wo: WorkOrderDetail, path: "control" | "dispatch" | "review", done?: () => void) {
  const { queryClient } = useServices();
  const refresh = () => {
    for (const id of wo.managed?.members ?? [wo.id]) void queryClient.invalidateQueries({ queryKey: qk.workOrder(id) });
    void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
  };
  const action = useCommand((payload: Record<string, unknown>) => ({
    method: "POST", path: "/work-orders/" + encodeURIComponent(wo.id) + "/" + path, body: payload,
  }), { reuseUnknownReceipt: true, onSuccess: () => { done?.(); refresh(); } });
  return { ...action, send: (payload: Record<string, unknown>) => {
    if (!action.isPending) action.mutate(payload, { onError: refresh });
  } };
}

function Evidence({ c }: { c: Criterion }) {
  return <>
    <strong>{verdict[c.status]} · {c.title}</strong>
    {c.evidenceClearedAt ? <p>证据已清除，当前无法复核 · <DayTime iso={c.evidenceClearedAt} />
      {c.reviewedAt && <> · 原核对时间 <DayTime iso={c.reviewedAt} /></>}</p> : c.evidence && <details className="fold">
      <summary>查看证据 · {c.source === "check" ? "平台检查" : "用户核对"}</summary>
      <div className="fold-body msg-text">{c.evidence}{c.reviewedAt && <p><DayTime iso={c.reviewedAt} /></p>}<ProofReferences proof={c} /></div>
    </details>}
  </>;
}

function Review({ wo, m, c, blocked }: Props & { c: Criterion; blocked: string | null }) {
  const [evidence, setEvidence] = useState("");
  const [status, setStatus] = useState<"passed" | "failed" | null>(null);
  const action = useManagedAction(wo, "review", () => setStatus(null));
  const valid = !!evidence.trim() && evidence.trim().length <= 4000;
  return <details className="fold">
    <summary>人工核对</summary>
    <div className="fold-body">
      <FormRows><TextAreaRow label="核对依据" hint="填写结果、版本和来源，最多 4000 字。不要写入密钥。" value={evidence} onChange={setEvidence} /></FormRows>
      <div className="goal-actions">
        <Button disabled={!valid} onClick={() => setStatus("failed")}>未通过</Button>
        <Button disabled={!valid || !!blocked} title={blocked ?? undefined} onClick={() => setStatus("passed")}>通过</Button>
      </div>
      <ConfirmDialog open={!!status} title={c.title} confirmVariant="primary" confirmLabel={status === "passed" ? "记录通过" : "记录未通过"}
        confirmDisabled={status === "passed" && !!blocked} pending={action.isPending} error={action.error} onCancel={() => setStatus(null)}
        onConfirm={() => {
          const { workOrderId: _id, ...body } = OrderReview.parse({ workOrderId: wo.id, revision: m.revision, criterionId: c.id, status, evidence });
          action.send(body);
        }}>
        <p className="msg-text">{evidence}</p>
        {status === "passed" && blocked && <p role="alert">{blocked}</p>}
        <p>记录后需修订才能重新验收或派发。全部通过将结束任务单。人工核对无法覆盖失败的平台检查。</p>
      </ConfirmDialog>
    </div>
  </details>;
}

function Dispatch({ wo, m, d }: Props & { d: Directory }) {
  const [preset, setPreset] = useState<"read_only" | "workspace_write">("read_only");
  const [runtimeId, setRuntimeId] = useState("");
  const [model, setModel] = useState("");
  const [reserve, setReserve] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const action = useManagedAction(wo, "dispatch", () => setConfirm(null));
  const owner = d.dots.find((x) => x.id === wo.dotId);
  const s = m.scope;
  if (s.kind === "materials") return <p>仅限提供的资料，不启动执行器。</p>;
  if (m.agentId || m.criteria.some((c) => c.status !== "pending")) return <p>本版已派发或验收。如需重做，请先修订。</p>;
  if (s.kind === "project" && !s.workspaceId) return <p>本单未固定工作区。需要执行时请新建目标并指定工作区。</p>;
  if (s.kind === "project" && !d.workspaces.some((w) => w.id === s.workspaceId && w.projectId === s.projectId && w.status === "ready"))
    return <p>指定的工作区暂不可用。</p>;
  const issue = owner ? candidateProblem(owner, s, d) : "找不到负责人";
  if (!owner || issue) return <p>{issue}</p>;
  const canWrite = s.kind === "project" && owner.permissionCeiling !== "read_only";
  const choices = executors(d, s, preset);
  const rt = choices.find((x) => x.id === runtimeId);
  const reserveUsd = Number(reserve);
  const valid = !m.strictBudget && (!m.goalBudgetUsd || (Number.isFinite(reserveUsd) && reserveUsd > 0)) && !!rt && (!model || rt.status.models.includes(model)) && (canWrite || preset === "read_only");
  const fingerprint = JSON.stringify([m.revision, m.goalBudgetUsd, reserve, owner.updatedAt, rt?.id, rt?.updatedAt, rt?.accountId, preset, model, rt?.defaultModel, executionTarget(d, s).version]);
  return <details className="fold">
    <summary>选择执行器并派发</summary>
    <div className="fold-body">
      <FormRows>
        {m.goalBudgetUsd && <TextRow label="本次预留（美元）" hint="填写正数。若有未核对费用，需先回到原单对账。" value={reserve} onChange={setReserve} />}
        <SelectRow label="本次权限" value={preset} onChange={(p) => { setPreset(p); setRuntimeId(""); setModel(""); }}
          options={canWrite ? [{ value: "read_only", label: "只读" }, { value: "workspace_write", label: "工作区写入" }] : [{ value: "read_only", label: "只读" }]} />
        <SelectRow label="执行器" value={runtimeId} onChange={(v) => { setRuntimeId(v); setModel(""); }}
          options={[{ value: "", label: choices.length ? "请选择" : "没有就绪的执行器" }, ...choices.map((x) => ({ value: x.id, label: x.name + " · " + x.id }))]} />
        {rt && <SelectRow label="模型" value={model} onChange={setModel}
          options={[{ value: "", label: rt.defaultModel ?? "使用条目默认值" }, ...rt.status.models.map((v) => ({ value: v, label: v }))]} />}
      </FormRows>
      <Button disabled={!valid} onClick={() => setConfirm(fingerprint)}>核对派发</Button>
      <ConfirmDialog open={confirm !== null} title={"派发第 " + m.revision + " 版"} confirmLabel="确认派发一次" confirmVariant="primary"
        confirmDisabled={!valid || confirm !== fingerprint} pending={action.isPending} error={action.error}
        onCancel={() => setConfirm(null)} onConfirm={() => {
          if (!valid || confirm !== fingerprint) return;
          const { workOrderId: _id, ...body } = OrderDispatch.parse({ workOrderId: wo.id, revision: m.revision, runtimeId, preset, ...(m.goalBudgetUsd && { reserveUsd }), ...(model && { model }) });
          action.send(body);
        }}>
        <p>{wo.title} · {scopeLabel(d, s)}</p>
        {m.goalBudgetUsd && <p>本次预留 {reserveUsd} 美元，目标共享预算 {m.goalBudgetUsd} 美元。实际费用可能超出预留。</p>}
        <p>{rt?.name} · {model || rt?.defaultModel || "默认模型"} · {preset === "read_only" ? "只读" : "允许写入此工作区"} · 禁止联网</p>
        {m.inputs?.map(i => <p className="msg-text" key={i.workOrderId}>同时发送获准摘要 · {i.workOrderId} 第 {i.revision} 版 · {i.summary}</p>)}
        <p>会将本项要求与验收清单交给执行器，可能产生费用。沿用任务单、Dot 和平台预算，仍需满足平台审批。</p>
        {confirm !== fingerprint && <p role="alert">配置已变化，请返回核对。</p>}
      </ConfirmDialog>
    </div>
  </details>;
}

function Revise({ wo, m }: Props) {
  const [description, setDescription] = useState(wo.description);
  const [text, setText] = useState(m.criteria.map((c) => c.title).join("\n"));
  const [open, setOpen] = useState(false);
  const action = useManagedAction(wo, "control", () => setOpen(false));
  const parsed = OrderControl.safeParse({ workOrderId: wo.id, revision: m.revision, action: "revise", description, criteria: lines(text) });
  return <details className="fold">
    <summary>修订或重做</summary>
    <div className="fold-body">
      <FormRows>
        <TextAreaRow label="修订后的要求" value={description} onChange={setDescription} />
        <TextAreaRow label="修订后的验收清单" hint="每行一条，最多 20 条。" value={text} onChange={setText} />
      </FormRows>
      <Button disabled={!parsed.success} onClick={() => setOpen(true)}>核对改动</Button>
      <ConfirmDialog open={open} title="确认修订" confirmLabel="保存新版本" confirmVariant="primary"
        pending={action.isPending} error={action.error} onCancel={() => setOpen(false)} onConfirm={() => {
          if (!parsed.success) return;
          const { workOrderId: _id, ...body } = parsed.data;
          action.send(body);
        }}>
        <strong>第 {m.revision} 版</strong>
        <p className="msg-text">{wo.description}{"\n"}{m.criteria.map((c) => c.title).join("\n")}</p>
        <strong>第 {m.revision + 1} 版</strong>
        <p className="msg-text">{description}{"\n"}{text}</p>
        <p>保留原记录，清空接单确认与获准摘要，重新逐项验收。不会自动重派。</p>
      </ConfirmDialog>
    </div>
  </details>;
}

export function ManagedPanel({ wo, m, compact = false }: Props & { compact?: boolean }) {
  const d = useDirectory();
  const disconnected = useGoalDisconnected();
  const machineProblem = !d.pending && !d.error && executionTarget(d, m.scope).blocked;
  const orders = useWorkOrders({});
  const attempt = useAttemptEvidence(m, wo.id);
  const control = useManagedAction(wo, "control");
  const owner = d.dots.find((x) => x.id === wo.dotId);
  const active = !m.supersededBy && !WORK_ORDER_DONE.includes(wo.status);
  const siblings = orders.data?.items.filter((x) => x.managed?.goalId === m.goalId && !x.managed.supersededBy) ?? [];
  const lookup = (id: string) => siblings.find(x => x.id === id)?.managed;
  const cleared = evidenceCleared(m, lookup);
  const waiting = m.dependsOn.filter((id) => !siblings.some((x) => x.id === id && x.status === "completed" && x.managed &&
    !evidenceCleared(x.managed, lookup) && x.managed.criteria.every((c) => c.status === "passed")));
  const settled = m.criteria.filter((c) => c.status === "passed").length;
  const expired = !!m.accepted && (m.accepted.revision !== m.revision || (!!owner && m.accepted.generation !== (owner.contextGeneration ?? 1)));
  const ready = active && !cleared && !disconnected && !m.paused && !m.blockedBy && !expired && !waiting.length && !orders.error;
  const processing = ready && (!!m.accepted || !!m.agentId || m.criteria.some(c => c.status !== "pending"));
  const version = [wo.id, m.revision, owner?.contextGeneration ?? 1, cleared].join("/");
  return <section className="goal-summary">
    <h2>{m.goalTitle} · 第 {m.revision} 版</h2>
    {m.replaces && <a className="link" href={links.workOrder(m.replaces)}>查看被接替的原单</a>}
    {m.supersededBy ? <p className="notice">本单已改派，仅供查阅。<a href={links.workOrder(m.supersededBy)}>查看接替单</a></p> :
      <GoalControls m={m} items={siblings} compact={compact} />}
    <div className="goal-actions">
      <DotChip dotId={wo.dotId} />
      <strong>{!active ? "已结束" : m.paused ? "已暂停" : waiting.length ? "等待前置项" : m.criteria.some((c) => c.status === "failed") ? "验收未通过" : m.agentId ? "已派发" : m.accepted ? "已接单" : "待接单"}</strong>
      {active && !m.blockedBy && <Button disabled={control.isPending || (m.paused && disconnected)} onClick={() => control.send({ revision: m.revision, action: m.paused ? "resume" : "pause" })}>
        {m.paused ? "恢复任务" : "暂停并停止执行"}
      </Button>}
    </div>
    {active && m.paused && <p>已阻止新执行。请在 Agent 时间线确认停止结果，恢复不会自动重派。</p>}
    <ErrorBox error={control.error ?? d.error ?? orders.error} />
    <p>{scopeLabel(d, m.scope)}</p>
    {machineProblem && <p className="notice" role="status">{machineProblem}。断线期间请先核对停止回执。</p>}
    {!compact && !disconnected && <ManagedSettlement key={wo.id + ":" + m.revision} wo={wo} m={m} d={d} evidenceUnavailable={cleared} />}
    {cleared && <p role="alert">本单或前置交付的依据已清除，当前无法复核。原判定仅供查阅，不能用于新的验收、共享或合并。</p>}
    {m.blockedBy && <p role="alert">{m.blockedBy}</p>}
    {expired && active && !m.paused && <p role="alert">原接单已过期，请核对当前权限和执行结果后修订。</p>}
    {!compact && !m.supersededBy && <DeliveryInputs key={version} wo={wo} m={m} d={d} siblings={siblings}
      ready={ready && !d.error && !d.pending} pending={control.isPending} send={control.send} />}
    {m.agentId && <AttemptEvidence agentId={m.agentId} attempt={attempt} />}
    {siblings.length > 1 && <details className="fold" open={!!waiting.length}>
      <summary>同一目标与依赖 · {siblings.length} 项</summary>
      <ul>{siblings.filter((x) => x.id !== wo.id).map((x) => <li key={x.id}>
        {waiting.includes(x.id) ? "等待验收 · " : m.dependsOn.includes(x.id) ? "前置已通过 · " : ""}
        <a href={links.workOrder(x.id)}>{x.title}</a>
      </li>)}</ul>
    </details>}
    <h3>验收清单 · {settled} / {m.criteria.length} 已通过</h3>
    {m.criteria.map((c) => <div className="card goal-summary" key={c.id}>
      <Evidence c={c} />
      {!compact && processing && c.status === "pending" && <Review key={version} wo={wo} m={m} c={c}
        blocked={m.changedHead ? "工作区提交已变化，请修订任务后重新核对。" : attempt.blocked} />}
    </div>)}
    {compact ? <a className="link" href={links.workOrder(wo.id)}>打开详情核对与办理</a> : <>
      {processing && !d.error && !d.pending && <Dispatch key={version} wo={wo} m={m} d={d} />}
      {active && !disconnected && <Revise key={version} wo={wo} m={m} />}
      {active && !disconnected && m.paused && m.members?.includes(wo.id) && !d.error && !d.pending && (
        <Reassign key={version} d={d} currentId={wo.dotId} workOrderId={wo.id} revision={m.revision} />
      )}
      {owner && !d.error && <ManagedConversation key={version} dot={owner} workOrderId={wo.id} m={m} ready={ready} />}
      {m.history.map((h) => <details className="fold" key={h.revision}>
        <summary>历史 · 第 {h.revision} 版 · <DayTime iso={h.changedAt} /></summary>
        <div className="fold-body goal-summary">
          {h.reason && <p>{h.reason}</p>}
          {h.accepted && <p>第 {h.accepted.revision} 版接单 · {h.accepted.dotId} · <DayTime iso={h.accepted.at} /></p>}
          {h.inputs?.map(i => <p key={i.workOrderId}>曾引用 {i.workOrderId} · 第 {i.revision} 版 · {i.criterionId}</p>)}
          <p className="msg-text">{h.description}</p>
          {h.criteria.map((c) => <div key={c.id}><Evidence c={c} /></div>)}
          {h.agentId && <a href={links.agent(h.agentId)}>旧版执行记录</a>}
        </div>
      </details>)}
    </>}
  </section>;
}
