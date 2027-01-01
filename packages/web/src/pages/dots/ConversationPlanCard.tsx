// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ConversationPlan, Dot, PlanEdit, PlanOption } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { links } from "../../lib/router.ts";
import { dialogueOrigin, readDialogueDraft, saveDialogueDraft, type ReplyReference } from "./dialogue.ts";
import { changePlanResource, conversationPlansKey, conversationPlansPath, planAttemptLabel, planCanApprove, planEdit, planEditChanged, planEdits, planEditsValid, planOrigin, planPreviewKey, planStateLabel } from "./conversationPlan.ts";
import "./conversationPlan.css";

export type PlanProposal = { draftKey: string; requestId: string; text: string; suggestionId?: string; reference: ReplyReference | null; complete: () => void };

/** This workspace only lists plans. Ordinary answers never depend on its result. */
export function ConversationPlans({ dot, proposal, disabledReason, created, legacy }: {
  dot: Dot; proposal: PlanProposal | null; disabledReason: string | null;
  created: () => void; legacy: (proposal: PlanProposal) => void;
}) {
  const { api, queryClient } = useServices();
  const readOnly = useReadOnly();
  const path = conversationPlansPath(dot.id);
  const key = conversationPlansKey(dot);
  const source = JSON.stringify(key);
  const live = useRef(source); live.current = source;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [previewVersion, setPreviewVersion] = useState(0);
  const plans = useQuery({ queryKey: key, queryFn: () => api.post<{ plans: ConversationPlan[] }>(path, { ...planOrigin(dot), action: "list" }),
    retry: false, refetchInterval: query => query.state.data?.plans.some(plan =>
      plan.items.some(item => item.attempt && ["active", "waiting"].includes(item.attempt.outcome ?? ""))) ? 10_000 : false });
  useEffect(() => {
    if (!proposal || readOnly || disabledReason) return;
    let current = true;
    const currentSource = source;
    const storage = planPreviewKey(dot, proposal.text, proposal.reference?.reference, proposal.suggestionId);
    const { requestId } = proposal;
    saveDialogueDraft(storage, requestId);
    setBusy(true); setError(null); setPreviewFailed(false);
    void api.post<ConversationPlan>(path, { ...dialogueOrigin(dot), action: "preview", requestId, text: proposal.text, suggestionId: proposal.suggestionId,
      ...(proposal.reference && { reference: proposal.reference.reference }) }).then(async plan => {
      if (!current || live.current !== currentSource) return;
      await queryClient.cancelQueries({ queryKey: key });
      if (!current || live.current !== currentSource) return;
      queryClient.setQueryData<{ plans: ConversationPlan[] }>(key, old => ({ plans: [plan, ...(old?.plans ?? []).filter(p => p.id !== plan.id)] }));
      // An unresolved retry keeps its ID. A later, explicit submission of the
      // same words after a successful response must be a fresh, unapproved plan.
      if (readDialogueDraft(storage) === requestId) saveDialogueDraft(storage, "");
      setBusy(false); proposal.complete(); created();
    }).catch(cause => { if (current && live.current === currentSource) { setError(cause); setPreviewFailed(true); } })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [proposal, previewVersion, source, readOnly, disabledReason]);
  async function reload() {
    const result = await plans.refetch({ cancelRefetch: false });
    if (!result.error) { setError(null); return true; }
    return false;
  }
  const items = plans.error ? [] : plans.data?.plans ?? [];
  if (!proposal && !items.length && !plans.data?.plans.length) return null;
  return <section className="conversation-plans" aria-label="对话计划">
    <div className="conversation-plan-heading"><strong>对话计划</strong>
      <Button viewOnly size="sm" disabled={busy || plans.isFetching} onClick={() => { void reload(); }}>重新核对计划与状态</Button></div>
    {proposal && <div className="notice">
      <p className="msg-text">{proposal.text}</p>
      {proposal.reference && <p>本次引用 · {proposal.reference.title}</p>}
      {busy && <p role="status">正在整理计划，尚未批准执行。</p>}
      {previewFailed && <><p role="alert">计划尚未确认。原句保留，核对使用原请求编号，不会批准执行。</p>
        <Button disabled={busy || readOnly || !!disabledReason} onClick={() => setPreviewVersion(v => v + 1)}>核对原计划请求</Button></>}
      {!busy && !proposal.suggestionId && <Button viewOnly onClick={() => legacy(proposal)}>使用原任务表单（完整任务）</Button>}
    </div>}
    <ErrorBox error={error ?? plans.error} />
    {plans.error && <p role="alert">新计划路径可能尚未开启或连接不可用。当前卡片不能批准；需要时可从原任务表单继续核对。</p>}
    {items.map(plan => <ConversationPlanCard key={plan.id + ":" + plan.version} plan={plan}
      blocked={disabledReason || (plans.error ? "无法核实当前计划，请重新加载。" : null)}
      reload={reload} act={async body => {
        if (readOnly || disabledReason || plans.error) throw Error("当前无法变更计划，请核对授权和连接。");
        const result = await api.post<ConversationPlan>(path, { ...planOrigin(dot), ...body });
        if (live.current !== source) return;
        await queryClient.cancelQueries({ queryKey: key });
        if (live.current !== source) return;
        queryClient.setQueryData<{ plans: ConversationPlan[] }>(key, old => ({ plans: (old?.plans ?? []).map(p => p.id === result.id ? result : p) }));
        void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
      }} />)}
  </section>;
}

function ResourceSelect({ label, value, options, disabled, onChange }: {
  label: string; value: string | null; options: PlanOption[]; disabled: boolean; onChange: (value: string) => void;
}) {
  return <label><span>{label}</span><select aria-label={label} value={value ?? ""} disabled={disabled} onChange={event => onChange(event.target.value)}>
    <option value="">请选择并核对范围</option>
    {value && !options.some(option => option.id === value) && <option value={value}>原选择已不可用 · {value}</option>}
    {options.map(option => <option key={option.id} value={option.id}>{option.label}{option.reason ? " · " + option.reason : ""}</option>)}
  </select></label>;
}

export function ConversationPlanCard({ plan, blocked, act, reload }: {
  plan: ConversationPlan; blocked: string | null;
  act: (body: Record<string, unknown>) => Promise<void>; reload: () => Promise<boolean>;
}) {
  const readOnly = useReadOnly();
  const [selected, setSelected] = useState<number[]>([]);
  const [edits, setEdits] = useState<PlanEdit[]>(() => planEdits(plan));
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const lock = useRef(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const deadline = now < plan.approveUntil ? plan.approveUntil : plan.expires;
    if (now >= deadline) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(1, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [now, plan.approveUntil, plan.expires]);
  const changed = planEditChanged(plan, edits);
  const validEdits = planEditsValid(edits);
  const terminal = ["approved", "discarded"].includes(plan.state);
  const expired = plan.expires <= now;
  const disabled = busy || uncertain || !!blocked || readOnly || terminal || expired;
  const update = (index: number, edit: PlanEdit) => { setEdits(previous => previous.map((item, i) => i === index ? edit : item)); setNotice(""); };
  const pending = plan.items.filter(item => !item.attempt);
  const grouped = pending.length > 1 && !terminal;
  const singleReady = (index: number) => planSelectionMissingParents(plan, [index]).length === 0;
  const split = planSelectionMissingParents(plan, selected).length > 0;
  const canBatch = selected.length >= 1 && selected.length <= 16 && !split &&
    selected.every(i => planCanApprove(plan, plan.items[i]!, now));
  async function submit(action: "edit" | "save" | "discard" | "approve" | "approve_group", selected?: number[]) {
    if (action === "approve_group" && (!canBatch || !selected || selected.length < 2 || selected.length > 16)) return;
    if (action === "approve" && (!selected || selected.length !== 1 || !singleReady(selected[0]!) || !planCanApprove(plan, plan.items[selected[0]!]!, now))) return;
    if (lock.current || disabled || (changed && action !== "edit") || (action === "edit" && !validEdits)) return;
    lock.current = true; setBusy(true); setError(null); setNotice("");
    try {
      await act({ action, id: plan.id, version: plan.version, ...(action === "edit" ? { items: edits.map(planEdit) } : {}), ...(selected && { selected }) });
      setNotice(action === "edit" ? "已重新核对修改后的计划；尚未批准新增执行。" : action === "save" ? "仅保存计划，没有创建任务或启动检查。" : action === "discard" ? "已放弃未批准的计划。" :
        action === "approve_group" ? "已提交所选检查。等待前置验收的项目不会提前启动。" : "已提交本人对这一项检查的批准，请按下方状态核对结果。");
    } catch (cause) { setError(cause); setUncertain(true); }
    finally { lock.current = false; setBusy(false); }
  }
  return <article className="conversation-plan" data-plan-id={plan.id} aria-label={"计划 · " + (plan.items[0]?.title || plan.id)}>
    <div className="conversation-plan-heading"><strong>{plan.items[0]?.title || "计划"}</strong><span role="status">{planStateLabel(plan.state)}</span></div>
    {plan.sourceLabel && <p className="small muted">本次引用来源 · {plan.sourceLabel}</p>}
    <details><summary>原句、决定与本次禁令</summary><p className="msg-text">{plan.text}</p>
      {plan.decisions.map((text, i) => <p key={"decision:" + i}>已提取决定 · {text}</p>)}
      <p>编辑计划不会移除原句中的禁令；范围与条件变化后须按新卡核对。</p>
    </details>
    {!!plan.restrictions.length && <div className="notice">{plan.restrictions.map((text, i) => <p key={i}>本次禁止 · {text}</p>)}</div>}
    <PlanProgress plan={plan} reload={reload} />
    <p>每项只允许一次只读检查，禁止外部联网。预算只作预留，不能保证硬性费用上限；要求硬上限时不能通过此路径批准。</p>
    {!terminal && plan.approveUntil > now && <p className="small muted">最晚启动时间为 {new Date(plan.approveUntil).toLocaleString()}。超过此时间需重新核对，已发出的检查不会重发。</p>}
    {grouped && <p>可单独批准独立项或先批准前置项，也可勾选 2 至 16 项一起办理。前置验收通过后才会启动后续检查，不会自动共享报告。未选项保留为草稿。</p>}
    {plan.items.map((item, index) => {
      const edit = edits[index]!;
      const itemDisabled = disabled || !!item.attempt;
      const resource = (field: "projectId" | "workspaceId" | "dotId" | "runtimeId", value: string) => update(index, changePlanResource(edit, field, value));
      const approved = !!item.attempt;
      return <fieldset key={index} disabled={itemDisabled} className="conversation-plan-item">
        <legend>第 {index + 1} 项 · {approved ? "已有批准记录" : "未批准"}</legend>
        {grouped && !approved && <label className="plan-check">
          <input type="checkbox" checked={selected.includes(index)} disabled={changed || !planCanApprove(plan, item, now) ||
            (!selected.includes(index) && selected.length >= 16)}
            onChange={event => setSelected(event.target.checked ? [...selected, index].sort((a, b) => a - b) : selected.filter(i => i !== index))} />
          一起办理第 {index + 1} 项</label>}
        <strong>{item.title}</strong><p className="msg-text">{item.description}</p>
        <p>验收依据 · {item.criterion}</p>
        <p>{item.projects.find(option => option.id === item.projectId)?.label || "项目待澄清"} · {item.workspaces.find(option => option.id === item.workspaceId)?.label || "固定工作区待澄清"}</p>
        <p>{item.owners.find(option => option.id === item.dotId)?.label || "负责人待澄清"} · {item.executors.find(option => option.id === item.runtimeId)?.label || "执行器与账户待澄清"}</p>
        <p>{item.budgetUsd === null ? "尚未指定预算预留，按当前平台费用策略核对。" : `预算预留 ${item.budgetUsd} 美元，不能保证硬性费用上限。`}</p>
        {!!item.dependsOn?.length && <p>等待第 {item.dependsOn.map(i => i + 1).join("、")} 项通过验收</p>}
        <details><summary>调整目标、范围、前置项和预算</summary><div className="conversation-plan-fields">
        <label><span>目标</span><input aria-label={`第 ${index + 1} 项目标`} value={edit.title} maxLength={160} onChange={event => update(index, { ...edit, title: event.target.value })} /></label>
        <label><span>检查范围与要求</span><textarea aria-label={`第 ${index + 1} 项检查范围与要求`} value={edit.description} rows={3} maxLength={6000} onChange={event => update(index, { ...edit, description: event.target.value })} /></label>
        <label><span>验收依据</span><textarea aria-label={`第 ${index + 1} 项验收依据`} value={edit.criterion} rows={2} maxLength={1000} onChange={event => update(index, { ...edit, criterion: event.target.value })} /></label>
        <ResourceSelect label={`第 ${index + 1} 项项目`} value={edit.projectId} options={item.projects} disabled={itemDisabled} onChange={value => resource("projectId", value)} />
        <ResourceSelect label={`第 ${index + 1} 项固定工作区`} value={edit.workspaceId} options={item.workspaces} disabled={itemDisabled || edit.projectId !== item.projectId} onChange={value => resource("workspaceId", value)} />
        <ResourceSelect label={`第 ${index + 1} 项负责人`} value={edit.dotId} options={item.owners} disabled={itemDisabled || edit.projectId !== item.projectId || edit.workspaceId !== item.workspaceId} onChange={value => resource("dotId", value)} />
        <ResourceSelect label={`第 ${index + 1} 项执行器与账户`} value={edit.runtimeId} options={item.executors} disabled={itemDisabled || edit.projectId !== item.projectId || edit.workspaceId !== item.workspaceId || edit.dotId !== item.dotId} onChange={value => resource("runtimeId", value)} />
        {!item.attempt && !!item.executorNotes?.length && <details>
          <summary>为什么推荐这些执行器？</summary>
          <p>先核对授权、隔离、预算和可用性，再参考职责默认、模型、额度采样时间、排队和可比单价。排队数不能预测完成时间。换账户需重新确认。</p>
          <ul>{item.executorNotes.map(option => <li key={option.id}>
            {item.executors.find(e => e.id === option.id)?.label} · {option.note}
          </li>)}</ul>
        </details>}
        {index > 0 && !approved && edits.slice(0, index).map((earlier, i) =>
          <label key={i} className="plan-check">
            <input type="checkbox" checked={!!edit.dependsOn?.includes(i)}
              disabled={!edit.dependsOn?.includes(i) && (edit.dependsOn?.length ?? 0) >= 15}
              onChange={event => update(index, { ...edit, dependsOn: event.target.checked
                ? [...(edit.dependsOn ?? []), i].sort((a, b) => a - b) : edit.dependsOn?.filter(j => j !== i) })} />
            先验收第 {i + 1} 项 · {earlier.title}</label>)}
        <label><span>预算预留（美元，可留空）</span><input aria-label={`第 ${index + 1} 项预算预留`} type="number" min="0" max="10000" step="any" value={edit.budgetUsd ?? ""} onChange={event => update(index, { ...edit, budgetUsd: event.target.value === "" ? null : Number(event.target.value) })} /></label>
        </div></details>
        {!!item.issues.length && <div role="status">{item.issues.map((issue, i) => <p key={i}>{issue}</p>)}</div>}
        {!approved && !item.issues.length && <Button variant="primary" disabled={disabled || changed || !!selected.length || !singleReady(index) || !planCanApprove(plan, item, now)} onClick={() => { void submit("approve", [index]); }}>{plan.items.length === 1 ? "允许这次只读检查" : `仅批准第 ${index + 1} 项只读检查`}</Button>}
        {item.attempt && <div className="conversation-plan-attempt"><p role="status">检查状态 · {planAttemptLabel(item.attempt.state)}。已有批准记录不会再次派发。</p>
          {item.attempt.note && <p>{item.attempt.note}</p>}
          <a className="link" href={links.workOrder(item.attempt.orderId)}>查看原任务与检查记录</a><p className="small muted">执行记录 {item.attempt.agentId} · 任务版本 {item.attempt.revision}</p></div>}
      </fieldset>;
    })}
    {grouped && !!selected.length && <div className="notice">
      <p>已选第 {selected.map(i => i + 1).join("、")} 项，各执行一次。{selected.every(i => plan.items[i]?.budgetUsd != null)
        ? "合计预留 " + Number(selected.reduce((sum, i) => sum + plan.items[i]!.budgetUsd!, 0).toFixed(8)) + " 美元。"
        : "部分项目未设预留，实际费用待执行后核对。"}</p>
      {split && <p role="status">请一起勾选有关联的前后项，或调整前置关系后重新核对。</p>}
      <div className="conversation-plan-actions">
        <Button variant="primary" disabled={disabled || changed || !canBatch} onClick={() => { void submit(selected.length === 1 ? "approve" : "approve_group", selected); }}>批准所选 {selected.length} 项只读检查</Button>
        <Button viewOnly disabled={busy} onClick={() => setSelected([])}>清空选择</Button>
      </div>
    </div>}
    {changed && <p role="status">本地修改尚未核对。先更新计划卡，核对新的范围、候选与费用后再批准。</p>}
    {changed && !validEdits && <p role="alert">请补齐目标、检查要求和验收依据；预算可留空，填写时须大于 0 且不超过 10000 美元。</p>}
    {blocked && <p role="alert">{blocked}</p>}
    {expired && <p role="alert">计划已到期，不能续用原批准条件。请回原句重新核对。</p>}
    {!expired && plan.approveUntil <= now && !terminal && <p role="alert">本卡批准条件已过期；请重新核对计划，不能沿用旧卡批准。</p>}
    {uncertain && <div role="alert"><p>请求结果尚未确认，所有变更已锁定。先重新读取状态，不会重发批准或检查。</p>
      <Button viewOnly disabled={busy} onClick={() => { setBusy(true); void reload().then(ok => { if (ok) { setUncertain(false); setError(null); setNotice("已读回当前计划；仅恢复内容，没有新增批准。"); } }).finally(() => setBusy(false)); }}>只读取当前计划状态</Button></div>}
    {!terminal && <div className="conversation-plan-actions">
      <Button disabled={disabled || (!changed && plan.approveUntil > now && !plan.items.some(item => item.issues.length > 0)) || !validEdits} onClick={() => { void submit("edit"); }}>更新计划并重新核对</Button>
      <Button disabled={disabled || changed} onClick={() => { void submit("save"); }}>只保存计划</Button>
      <Button disabled={disabled || changed} onClick={() => { void submit("discard"); }}>放弃未批准的计划</Button>
    </div>}
    <ErrorBox error={error} />
    {notice && <p role="status">{notice}</p>}
    <p className="small muted">计划 {plan.id} · 版本 {plan.version} · 保留至 {new Date(plan.expires).toLocaleString()}。刷新只恢复卡片与真实状态，不恢复任何批准。</p>
  </article>;
}

/** A selected successor needs its unverified predecessors in this same approval. Outgoing edges do not bind a prefix. */
export function planSelectionMissingParents(plan: ConversationPlan, selected: readonly number[]): number[] {
  return [...new Set(selected.flatMap(index => (plan.items[index]?.dependsOn ?? []).filter(parent =>
    !selected.includes(parent) && plan.items[parent]?.attempt?.outcome !== "verified")))];
}

type ProgressItem = { index: number; attempt: NonNullable<ConversationPlan["items"][number]["attempt"]> & { groupSize?: number } };

/** New cards prove complete membership; older cards without groupSize retain their previous behavior. */
export function planPauseGroupComplete(group: readonly ProgressItem[]): boolean {
  return !!group.length && new Set(group.map(job => job.attempt.orderId)).size === group.length &&
    group.every(job => job.attempt.groupSize === undefined || job.attempt.groupSize === group.length);
}

function PlanProgress({ plan, reload }: { plan: ConversationPlan; reload: () => Promise<boolean> }) {
  const jobs: ProgressItem[] = plan.items.flatMap(({ attempt }, index) => attempt ? [{ index, attempt }] : []);
  if (!jobs.length) return null;
  const groups = new Map<string, ProgressItem[]>();
  for (const job of jobs) {
    const id = job.attempt.goalId;
    if (id) groups.set(id, [...(groups.get(id) ?? []), job]);
  }
  const verified = jobs.filter(j => j.attempt.outcome === "verified");
  const decisions = jobs.filter(j => ["changed", "failed", "review", "unknown"].includes(j.attempt.outcome ?? ""));
  return <section aria-label="办理进度">
    <p role="status">已核实 {verified.length} / {jobs.length} 项{decisions.length ? " · 需你核对 " + decisions.length + " 项" : ""}</p>
    {verified.map(({ index, attempt }) => <p key={index}><a className="link" href={links.workOrder(attempt.orderId)}>查看已验收的第 {index + 1} 项</a></p>)}
    {[...groups].map(([id, group]) => group.some(job => job.attempt.canPause)
      ? <PlanPause key={id} goalId={id} group={group} reload={reload} /> : null)}
  </section>;
}

function PlanPause({ goalId, group, reload }: { goalId: string; group: ProgressItem[]; reload: () => Promise<boolean> }) {
  const complete = planPauseGroupComplete(group);
  const cmd = useCommand((item: ProgressItem | null) => {
    if (item) return { method: "POST", path: "/work-orders/" + encodeURIComponent(item.attempt.orderId) + "/control",
      body: { action: "pause", revision: item.attempt.revision } };
    if (!complete || group.length < 2) throw Error("当前卡片未包含整组有效成员，请到当前目标页核对后暂停整组。");
    return { method: "POST", path: "/goals/" + encodeURIComponent(goalId) + "/control",
      body: { action: "pause", revisions: group.map(({ attempt }) => ({ workOrderId: attempt.orderId, revision: attempt.revision })) } };
  }, { reuseUnknownReceipt: true, onSuccess: () => { void reload(); } });
  return <div className="conversation-plan-actions">
    {group.map(job => job.attempt.canPause &&
      <Button key={job.index} size="sm" disabled={cmd.isPending} onClick={() => cmd.mutate(job)}>暂停第 {job.index + 1} 项</Button>)}
    {complete && group.length > 1 && <Button size="sm" disabled={cmd.isPending} onClick={() => cmd.mutate(null)}>暂停整组（第 {group.map(x => x.index + 1).join("、")} 项）</Button>}
    {!complete && <p role="status">当前卡片未包含整组有效成员，仍可暂停上面的活跃单项。<a className="link" href={links.workOrder(group[0]!.attempt.orderId)}>打开当前目标，核对全部成员并暂停整组</a></p>}
    <ErrorBox error={cmd.error} />
  </div>;
}
