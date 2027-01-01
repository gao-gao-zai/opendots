// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useServices } from "../../api/services.ts";
import { useReadOnly } from "../../lib/readOnly.ts";
import { GoalScope, previewGoalRouting, runtimeDefaultModel, type GoalOrigin } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMachines } from "../../api/machines.ts";
import { useAgents, useDots, useProjects, useSettings, useWorkspaces } from "../../api/queries.ts";
import { useRuntimes } from "../../api/runtimes.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, PickRow, SelectRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links, navigate } from "../../lib/router.ts";
import { availableWorkspaces, blankItem, candidateProblem, executionTarget, executors, goalPreview, machineLabel, recommend, scopeLabel, proposalItems, selectionFor, type Directory, type ItemDraft, type SuggestedGoal } from "./goalDraft.ts";
import "./goals.css";
import { PlanFields, PlanSummary } from "./ManagedPlan.tsx";
import { LegacyWork } from "./LegacyWork.tsx";
import { clarificationStamp, globalProposalQuestions, lines, needsClarification, partitionGoalItems, resourceOrigin, selectedGoalItems } from "./goalDraft.ts";
import { ResumeDrafts } from "./GoalDrafts.tsx";
import type { GoalFollowUp } from "@opendots/contracts";
import { GoalContinuation } from "./GoalContinuation.tsx";
import { ApiRequestError } from "../../api/client.ts";

export function useDirectory() {
  const dots = useDots();
  const projects = useProjects();
  const machines = useMachines();
  const runtimes = useRuntimes();
  const workspaces = useWorkspaces();
  // 排序提示不可用时仍允许手动选择。排队数不代表精确等待时间。
  const preferences = useSettings();
  const waiting = useAgents({ status: "queued" });
  const queued = new Map<string, number>();
  for (const a of waiting.data?.items ?? []) queued.set(a.runtimeId, (queued.get(a.runtimeId) ?? 0) + 1);
  const queries = [dots, projects, machines, runtimes, workspaces];
  return {
    pending: queries.some((q) => q.isPending),
    error: queries.find((q) => q.error)?.error,
    dots: dots.data?.items ?? [],
    projects: projects.data?.items ?? [],
    machines: machines.data?.items ?? [],
    runtimes: runtimes.data?.items ?? [],
    preferredRuntime: preferences.data?.agents?.defaultRuntime,
    codexDefaultModel: preferences.data?.codex?.defaultModel,
    queued: waiting.data ? queued : undefined,
    workspaces: workspaces.data?.items ?? [],
  };
}

export function switchDraft(drafts: Map<string, ItemDraft>, item: ItemDraft, owner: string, scope: GoalScope | null) {
  const from = item.scope;
  if (from) drafts.set(JSON.stringify(from), item);
  const saved = scope && drafts.get(JSON.stringify(scope));
  if (saved) return saved;
  // Consume the unpinned project draft on first binding. Undoing the selection
  // must not expose it to a second workspace through the project-level option.
  const firstPin = scope?.kind === "project" && !!scope.workspaceId &&
    from?.kind === "project" && from.projectId === scope.projectId && !from.workspaceId &&
    ![...drafts.values()].some(x => x.scope?.kind === "project" && x.scope.projectId === scope.projectId && x.scope.workspaceId);
  if (from && !firstPin) return blankItem(owner, scope);
  if (firstPin) drafts.delete(JSON.stringify(from));
  const { allowMerge: _permission, ...draft } = item;
  return { ...draft, scope };
}

export function ItemFields({ item, earlier, d, change, owner, reassign = false }: {
  item: ItemDraft; earlier: ItemDraft[]; d: Directory; change: (item: ItemDraft) => void; owner: string; reassign?: boolean;
}) {
  const set = (patch: Partial<ItemDraft>) => change({ ...item, ...patch });
  const s = item.scope;
  const drafts = useRef(new Map<string, ItemDraft>());
  const switchScope = (scope: GoalScope | null) => change(switchDraft(drafts.current, item, owner, scope));
  const choice = s && recommend(d, s, selectionFor(item));
  const dot = choice?.dot;
  const ready = s && (s.kind === "materials" || executors(d, s, "read_only").length > 0 ||
    (dot?.permissionCeiling !== "read_only" && executors(d, s, "workspace_write").length > 0));
  const duties = [...new Set(d.dots.flatMap((x) => x.responsibility?.defaultDuty || []))];
  return (
    <FormRows>
      <SelectRow label="本次范围" hint="各范围的草稿分开保留，切回原范围即可继续。关闭编辑器后清除。" ariaLabel="本次范围"
        value={s ? JSON.stringify(s.kind === "project" ? { kind: s.kind, projectId: s.projectId } : s) : ""}
        onChange={(v) => {
          const scope = v ? GoalScope.parse(JSON.parse(v)) : null;
          switchScope(scope);
        }}
        options={[
          { value: "", label: "选择项目、电脑或资料" },
          ...d.projects.map((p) => ({ value: JSON.stringify({ kind: "project", projectId: p.id }), label: "项目 · " + p.name + " · " + machineLabel(d, p.machineId) + " · " + p.rootPath + " · " + p.id })),
          { value: JSON.stringify({ kind: "host", machineId: null }), label: "电脑 · 本机" },
          ...d.machines.map((m) => ({ value: JSON.stringify({ kind: "host", machineId: m.id }), label: "电脑 · " + machineLabel(d, m.id) })),
          { value: JSON.stringify({ kind: "materials" }), label: "资料 · 仅本次提供的内容" },
        ]} />
      {s?.kind === "project" && (
        <SelectRow label="固定工作区" ariaLabel="固定工作区" value={s.workspaceId ?? ""}
          hint="派发前必须有固定工作区。不同工作区的草稿分别保留。"
          onChange={(id) => switchScope({ kind: "project", projectId: s.projectId, ...(id && { workspaceId: id }) })}
          options={[{ value: "", label: "不指定 · 本单将无法派发" }, ...availableWorkspaces(d, s.projectId)
            .map((w) => ({ value: w.id, label: [w.branch, w.path, w.id].filter(Boolean).join(" · ") }))]} />
      )}
      {!s && item.description && <div className="goal-summary">
        <p className="msg-text">{item.title} · {item.description}</p>
        <p role="status">这项工作在哪个项目、哪台电脑或哪份资料上进行？同名项目请核对机器、路径和编号。</p>
      </div>}
      {s && <>
        {!!duties.length && <SelectRow label="默认职责" value={item.duty} onChange={(duty) => set({ duty })}
          options={[{ value: "", label: "不指定" }, ...duties.map((v) => ({ value: v, label: v }))]} />}
        <SelectRow label="调整负责人" ariaLabel="调整负责人" value={item.dotId} onChange={(dotId) => set({ dotId })}
          options={[{ value: "", label: reassign ? "明确选择新负责人" : "按范围和职责推荐" }, ...d.dots.filter((x) => x.role === "specialist" && !x.archivedAt).map((x) => ({
            value: x.id, label: [x.name, x.charter.trim().split("\n")[0] || "未填职责，仅可手选", x.id,
              candidateProblem(x, s, d, "manual")].filter(Boolean).join(" · "),
          }))]} />
        <div className="notice info goal-summary" aria-live="polite">
          <strong>{dot?.name ?? "待选择"} · {choice?.reason}</strong>
          <p>{scopeLabel(d, s)}</p>
          {dot && <p>不接事项 · {dot.responsibility?.exclusions || "未注明"}。未授权合并、发布、删除或外发。</p>}
          {dot && <p>{dot.status === "running" && "负责人正在忙，可能需要等待。"}费用暂未知，默认沿用 Dot 和平台预算。</p>}
          {!ready && <p>{executionTarget(d, s).blocked ?? "缺少符合权限的执行器，只能先建单。"}</p>}
          {dot && dot.brain.kind !== "api" && <p>这位负责人可以普通聊天。任务内的持续对话需要 API 大脑，仍可登记任务并单独核对派发权限。</p>}
        </div>
        <TextRow label="交付项" hint={reassign ? "请重新填写标题" : "留空沿用目标标题"} maxLength={160} value={item.title} onChange={(title) => set({ title })} />
        <TextAreaRow label="具体要求与禁止事项" value={item.description} onChange={(description) => set({ description })} />
        <TextAreaRow label="验收清单" hint="每行一条，最多 20 条，每条最多 1000 字。更名后请重新核对该项证据规则。" value={item.criteria}
          onChange={criteria => set({ criteria, criterionRules: item.criterionRules && lines(criteria).map(c => item.criterionRules?.[lines(item.criteria).indexOf(c)] ?? {}) })} />
        <PlanFields scope={s} criteria={lines(item.criteria)} steps={item.steps} criterionRules={item.criterionRules} change={set} />
        {!reassign && s.kind === "project" && !!s.workspaceId && d.projects.some(p => p.id === s.projectId && p.machineId === null) &&
          <PickRow label="验收后允许本人另行批准合并到本机默认分支" checked={!!item.allowMerge} onChange={allowMerge => set({ allowMerge })} />}
        {earlier.map((other, i) => <PickRow key={i} label={"等待第 " + (i + 1) + " 项验收 · " + other.title}
          checked={item.dependsOn.includes(i)} onChange={(on) => set({ dependsOn: on ? [...item.dependsOn, i] : item.dependsOn.filter((n) => n !== i) })} />)}
      </>}
    </FormRows>
  );
}

function Proposal({ scope, onApply }: { scope: GoalScope | null; onApply: (p: SuggestedGoal) => void }) {
  const [prompt, setPrompt] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const { api } = useServices();
  const readOnly = useReadOnly();
  const preview = useMutation({
    mutationFn: ({ commandId, receiptOnly }: { commandId: string; receiptOnly: boolean }) =>
      api.post<SuggestedGoal>("/goals/preview", { commandId, prompt, receiptOnly, ...(scope && { scope }) }),
    retry: false, gcTime: 0,
  });
  return <details className="fold">
    <summary>请总 Dot 建议分工</summary>
    <div className="fold-body goal-summary">
      <FormRows><TextAreaRow label="交给总 Dot 的要求" hint="只写允许共享的内容（最多 6000 字）。可先在下方选择范围，未选时需逐项指定。"
        value={prompt} onChange={(s) => { preview.reset(); setPrompt(s); }} /></FormRows>
      <Button disabled={preview.isPending || !prompt.trim() || prompt.length > 6000} onClick={() => { preview.reset(); setConfirm(crypto.randomUUID()); }}>生成建议</Button>
      <ConfirmDialog open={!!confirm} title={preview.isError ? "核对分工建议" : "调用总 Dot 的模型？"}
        confirmLabel={preview.isError ? "只核对原回执" : "调用一次"} confirmVariant="primary"
        pending={preview.isPending} error={preview.error} onCancel={() => { if (!preview.isPending) setConfirm(null); }}
        onConfirm={() => {
          if (confirm && !readOnly && !preview.isPending)
            preview.mutate({ commandId: confirm, receiptOnly: preview.isError }, { onSuccess: () => setConfirm(null) });
        }}>
        {preview.isError ? <p>可在三分钟内查原回执，不会再调用模型。关闭后重新生成可能再次计费。</p> :
          <p>会向总 Dot 当前配置的大脑发送需求、范围类型和至多 50 位候选的名字、职责、示例与排除事项摘要，会消耗当前大脑用量。不会创建任务单或启动执行器。</p>}
      </ConfirmDialog>
      {preview.data && <>
        <strong>{preview.data.title}</strong>
        {globalProposalQuestions(preview.data).map((q, i) => <p key={i}>全局待澄清 · {q}</p>)}
        {preview.data.items.map((x, i) => <div key={i}><p className="msg-text">{i + 1}. {x.title} · {x.description}</p>
          {x.questions?.map((q, j) => <p key={j}>本项待澄清 · {q}</p>)}</div>)}
        <Button viewOnly disabled={!preview.data.items.length} onClick={() => onApply(preview.data)}>替换当前草稿并调整</Button>
      </>}
    </div>
  </details>;
}

export function GoalEditor({ owner, scope, close, origin, request = "", onSaved, followUp }: {
  owner: string; scope: GoalScope | null; close: () => void; origin?: GoalOrigin; followUp?: GoalFollowUp; request?: string; onSaved?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const d = useDirectory();
  const [title, setTitle] = useState("");
  const [items, setItems] = useState([{ ...blankItem(owner, scope), description: request }]);
  const [budget, setBudget] = useState("");
  const [strict, setStrict] = useState(false);
  const [questions, setQuestions] = useState<string[]>([]);
  const [clarified, setClarified] = useState<string | null>(null);
  const answers = JSON.stringify([questions, title, items]);
  const pendingQuestions = questions.length > 0 && clarified !== answers;
  const partition = partitionGoalItems(items, item => !!goalPreview(d, title, [{ ...item, dependsOn: [] }]), pendingQuestions);
  const selected = selectedGoalItems(items, partition.ready);
  const resolved = selected.length ? goalPreview(d, title, selected) : null;
  const transfer = !!origin && !!owner && resolved?.items.some(item => item.dotId !== owner);
  const chief = d.dots.find(x => x.role === "chief" && !x.archivedAt && !x.rotating && ["idle", "running"].includes(x.status));
  const [requestChief, setRequestChief] = useState(false);
  const listEntry = !origin && !scope;
  const byChief = listEntry && requestChief;
  const resourceEntry = !origin && (!!scope || !!partition.deferred.length || byChief);
  const coordinator = resourceEntry && resolved ? resourceOrigin(d, resolved.items, selected, byChief) : undefined;
  const source = origin && transfer && chief ? { ...origin, transfer: {
    chiefId: chief.id, generation: chief.contextGeneration ?? 1, confirmed: true as const,
  } } : origin ?? coordinator;
  const draft = !resolved || (transfer && !chief) || (resourceEntry && !coordinator) || (!!partition.deferred.length && !chief) ? null :
    { ...resolved, ...(source && { origin: source }), ...(followUp && { followUp }) };
  const budgetUsd = Number(budget);
  const registration = !budget.trim() ? draft : draft && Number.isFinite(budgetUsd) && budgetUsd > 0
    ? { ...draft, budgetUsd, strictBudget: strict } : null;
  const [draftGeneration, setDraftGeneration] = useState(0);
  const [continuation, setContinuation] = useState<{ created: Record<number, string>; goalId: string } | null>(null);
  const [receiptWarning, setReceiptWarning] = useState(false);
  const [confirmedIndices, setConfirmedIndices] = useState<number[]>([]);
  const proposalScope = items.length === 1 ? items[0]?.scope ?? null : null;
  const [routingEnabled, setRoutingEnabled] = useState(false);
  const [readOnlyFor, setReadOnlyFor] = useState<string | null>(null);
  const resource = JSON.stringify(proposalScope);
  const routing = routingEnabled && d.codexDefaultModel === undefined && d.runtimes.some(rt => rt.kind === "codex" && rt.enabled)
    ? { routing: undefined, message: "尚未读到 Codex 默认模型设置，可继续人工建单。" }
    : previewGoalRouting(d, registration, {
      enabled: routingEnabled, intent: readOnlyFor === resource ? "read_only" : "manual",
      source: origin ? "conversation" : draftGeneration ? "proposal" : "owner",
    });
  const preview = registration && routing.routing ? { ...registration, routing: routing.routing } : registration;
  const ranked = routing.routing && proposalScope ? executors(d, proposalScope, "read_only") : [];
  const [confirmation, setConfirmation] = useState<typeof preview>(null);
  const [versions, setVersions] = useState("");
  const version = JSON.stringify(preview?.items.map((x) => {
    const o = d.dots.find((dot) => dot.id === x.dotId);
    return [o?.name, o?.charter, o?.responsibility?.version, o?.contextGeneration, o?.permissionCeiling, executionTarget(d, x.scope).version];
  }));
  const create = useCommand((body: NonNullable<typeof preview>) => ({ method: "POST", path: "/goals", body }), {
    reuseUnknownReceipt: true,
    invalidate: () => [qk.workOrders()],
    onSuccess: (res) => {
      const result = res.result as { goalId?: string; workOrderIds?: string[] } | null;
      const first = result?.workOrderIds?.[0];
      if (!result?.goalId || !result.workOrderIds || result.workOrderIds.length !== confirmedIndices.length ||
          new Set(result.workOrderIds).size !== result.workOrderIds.length) {
        setReceiptWarning(true); setConfirmation(null); return;
      }
      if (confirmedIndices.length < items.length) {
        setContinuation({ goalId: result.goalId,
          created: Object.fromEntries(confirmedIndices.map((index, i) => [index, result.workOrderIds![i]!])) });
        setConfirmation(null); onSaved?.(); return;
      }
      onSaved?.();
      close();
      navigate(first ? links.workOrder(first) : links.workOrders());
    },
  });
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const changed = pendingQuestions || JSON.stringify(preview) !== JSON.stringify(confirmation) || !!d.error || version !== versions;
  const uncertain = create.isError && !(create.error instanceof ApiRequestError && create.error.status >= 400 && create.error.status < 500);
  if (continuation) return <GoalContinuation title={title} initialItems={items} initialCreated={continuation.created}
    goalId={continuation.goalId} questions={questions} close={close} onSaved={onSaved} />;
  return (
    <dialog className="dialog goal-editor" ref={dialog} aria-label="新建目标" onCancel={(e) => { e.preventDefault(); if (!create.isPending) close(); }}>
      <h2>新建目标</h2>
      {followUp && <p className="notice">关联已结束目标 {followUp.goalId}。仅保留来源链接，须重新填写要求并核对范围、负责人、预算与授权。</p>}
      <p className="muted">预览不派发任务。标题由各项共用，私有内容只填在对应的交付项。</p>
      {d.pending ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : <>
        {d.dots.some((x) => x.role === "chief" && !x.archivedAt) && (
          <Proposal key={JSON.stringify(proposalScope)} scope={proposalScope} onApply={(p) => {
            setTitle(p.title);
            setQuestions(globalProposalQuestions(p));
            setClarified(null);
            setDraftGeneration(n => n + 1);
            if (listEntry) setRequestChief(true);
            setItems(proposalItems(p, owner, proposalScope));
          }} />
        )}
        {questions.map((q, i) => <p className="notice" key={i}>请只在相关交付项内澄清 · {q}</p>)}
        <FormRows><TextRow label="目标标题" maxLength={160} value={title} onChange={setTitle} />
          <TextRow label="目标共享预算（美元）" value={budget} onChange={setBudget} hint="选填正数。所有交付项、修订和改派共享。预留无法截断已发出的计费调用。" />
          {!!budget.trim() && <PickRow label="严格限额（当前执行器无法保证上限，将禁止派发）" checked={strict} onChange={setStrict} />}
        </FormRows>
        {items.map((item, i) => <section key={draftGeneration + "-" + i}>
          <h2>交付项 {i + 1}</h2>
          <ItemFields item={item} earlier={items.slice(0, i)} d={d} owner={owner} change={(v) => setItems(items.map((x, j) => j === i ?
            { ...v, questions: x.questions, clarifiedFor: x.clarifiedFor } : x))} />
          {item.questions?.map((q, j) => <p className="notice" key={j}>本项待澄清 · {q}</p>)}
          {!!item.questions?.length && <FormRows><PickRow label="我已在本项要求中补充答案，并核对本项疑问"
            checked={!needsClarification(item)} onChange={on => setItems(items.map((x, j) => j === i ?
              { ...x, clarifiedFor: on ? clarificationStamp(x) : undefined } : x))} /></FormRows>}
          {partition.deferred.includes(i) && <p role="status">保留待安排 · 本项或其前置项需要澄清、选择范围或负责人。</p>}
        </section>)}
        <section className="goal-summary">
          <FormRows>
            <PickRow label="预演低风险自动分派" checked={routingEnabled}
              hint="仅对本次草稿生效。离线选人不调用模型、不计费、不外发，仍须本人核对建单。"
              onChange={on => { setRoutingEnabled(on); setReadOnlyFor(null); }} />
            {routingEnabled && <PickRow label="本人只登记这一项只读任务" disabled={!proposalScope}
              checked={readOnlyFor === resource} onChange={on => setReadOnlyFor(on ? resource : null)}
              hint="预演仅限本机固定工作区或本机只读电脑任务。执行器、费用与审批仍需另行确认。" />}
          </FormRows>
          {routingEnabled && <p role="status">{routing.routing ? "预演通过" : "保留人工确认"} · {
            !proposalScope ? items.length > 1 ? "多项任务需要本人核对。" : "请先选择一项任务的范围。" : routing.message
          }</p>}
          {!!ranked.length && <>
            <p>只读执行器按默认偏好、默认模型匹配、等量输入输出单价和排队数排序。未自动选定执行器。</p>
            <ol>{ranked.map(rt => <li key={rt.id}>{rt.name}{rt.id === d.preferredRuntime && " · 默认"}
              {" · "}{runtimeDefaultModel(rt, d.codexDefaultModel) ?? "驱动默认模型"}
              {" · "}{rt.price ? "每百万输入 / 输出 " + rt.price.inputPerM + " / " + rt.price.outputPerM + " 美元" : "单价未知"}
              {" · "}{d.queued ? "排队 " + (d.queued.get(rt.id) ?? 0) : "排队数未知"}</li>)}</ol>
          </>}
        </section>
        <div className="goal-actions">
          <Button viewOnly disabled={items.length >= 16} onClick={() => setItems([...items, blankItem(owner)])}>添加交付项</Button>
          {items.length > 1 && !draftGeneration && <Button viewOnly onClick={() => setItems(items.slice(0, -1))}>移除最后一项</Button>}
        </div>
        {questions.length > 0 && <FormRows><PickRow label="我已逐项核对上述疑问，并在对应交付项中说明需要的答案"
          checked={!pendingQuestions} onChange={on => setClarified(on ? answers : null)} /></FormRows>}
        {listEntry && <FormRows><PickRow label="由总 Dot 协调此目标，任务仍由各自的专业 Dot 办理"
          checked={requestChief} onChange={setRequestChief} /></FormRows>}
        {resourceEntry && resolved && !coordinator && <p role="alert">{byChief
          ? "总 Dot 当前不可用。请恢复后再确认，或取消由总 Dot 协调。"
          : "跨负责人协调需要可用的总 Dot。可先登记同一负责人能办理的交付项。"}</p>}
        {!!partition.deferred.length && !chief && <p role="status">分项先办后的接续需要可用的总 Dot。草稿保持待安排，请先配置协调者或补齐所有交付项。</p>}
        {transfer && <p className="notice">{chief ? "需要由总 Dot「" + chief.name + "」协调。请核对各项可共享的内容。" :
          "没有可用的总 Dot。可先移除跨职责交付项，仅登记当前负责人能办的工作，其他事项待安排。"}</p>}
        {!preview && <p className="muted">请填写目标标题、范围、负责人、具体要求（最多 12000 字）和不重复的验收清单。</p>}
      </>}
      <div className="dialog-actions">
        <Button viewOnly onClick={close}>取消</Button>
        <Button viewOnly variant="primary" disabled={!preview || pendingQuestions || !!d.error || receiptWarning} onClick={() => { create.reset(); setConfirmedIndices(partition.ready); setVersions(version); setConfirmation(preview); }}>核对目标</Button>
      </div>
      {receiptWarning && <p role="alert">建单回执无法完整核对，已停止再次建单。请先在任务列表核对原请求，避免重复。</p>}
      <ConfirmDialog open={!!confirmation} title={confirmation?.title} confirmLabel={transfer ? "同意转交并创建任务单" : "确认创建任务单"} confirmVariant="primary"
        confirmDisabled={changed && !uncertain} pending={create.isPending} error={create.error}
        onCancel={() => { if (!create.isPending && !uncertain) setConfirmation(null); }}
        onConfirm={() => { if ((!changed || uncertain) && confirmation && !create.isPending) create.mutate(confirmation); }}>
        {uncertain && <p role="alert">原请求结果尚未确认。请再次确认以核对同一请求回执；核对前不能改动内容或新建另一批，避免重复建单。</p>}
        {confirmation && <LegacyWork items={confirmation.items} />}
        {!!partition.deferred.length && <p className="notice">本次只创建原第 {partition.ready.map(i => i + 1).join("、")} 项；
          原第 {partition.deferred.map(i => i + 1).join("、")} 项保留待澄清。成功后留在此处，逐项确认追加到同一目标。共享预算适用于全部后续项。</p>}
        {transfer && <p>由总 Dot「{chief?.name}」协调。各负责人只接收对应交付项的要求和验收清单，不转发原会话或其他项的材料。</p>}
        {confirmation?.origin?.resourceGeneration && <p>协调者 · {d.dots.find(x => x.id === confirmation.origin!.dotId)?.name} · {confirmation.origin.dotId}。
          可从该 Dot 继续原任务，追加跨职责工作仍需本人同意。不会发送当前会话的内容。</p>}
        {confirmation?.routing && <p>只读选人预演通过。创建时将再次核对唯一负责人、授权范围和执行器资格。</p>}
        <p>只登记任务单。请在详情页确认接单，派发前还需单独确认执行器和权限，费用暂未知，沿用 Dot 与平台预算。</p>
        {questions.map((q, i) => <p className="notice" key={i}>请确认已澄清 · {q}</p>)}
        {confirmation?.budgetUsd && <p>共享预算 {confirmation.budgetUsd} 美元 · {confirmation.strictBudget ? "严格限额，当前无法派发" : "派发前预留，实际费用可能超过预留"}</p>}
        {confirmation?.items.map((x, i) => <section key={i} className="goal-summary">
          <strong>{i + 1}. {x.title} · {d.dots.find((o) => o.id === x.dotId)?.name} · {x.dotId}</strong>
          <p>{scopeLabel(d, x.scope)}</p>
          {x.allowMerge && <p>验收后允许本人另行批准合并，不会自动合并或发布。</p>}
          <p className="msg-text">{x.description}</p>
          <ul>{x.criteria.map((c, j) => <li key={j}>{c}</li>)}</ul>
          <PlanSummary steps={x.steps} criterionRules={x.criterionRules} />
          {!!x.dependsOn?.length && <p>等待第 {x.dependsOn.map((n) => n + 1).join("、")} 项</p>}
        </section>)}
        {changed && <p role="alert">候选或范围已变化，请返回重新核对。</p>}
      </ConfirmDialog>
    </dialog>
  );
}

export function GoalButton({ owner = "", scope = null, origin, followUp }: { owner?: string; scope?: GoalScope | null; origin?: GoalOrigin; followUp?: GoalFollowUp }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button viewOnly onClick={() => setOpen(true)}>{followUp ? "另建关联目标" : "新建目标"}</Button>
    {!owner && !scope && !origin && !followUp && <ResumeDrafts />}
    {open && <GoalEditor followUp={followUp} key={JSON.stringify([owner, scope, origin, followUp])} owner={owner} origin={origin} scope={scope} close={() => setOpen(false)} />}
  </>;
}
