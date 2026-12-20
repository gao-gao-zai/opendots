// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useServices } from "../../api/services.ts";
import { useReadOnly } from "../../lib/readOnly.ts";
import { GoalScope } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMachines } from "../../api/machines.ts";
import { useDots, useProjects, useWorkspaces } from "../../api/queries.ts";
import { useRuntimes } from "../../api/runtimes.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, PickRow, SelectRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links, navigate } from "../../lib/router.ts";
import { availableWorkspaces, blankItem, candidateProblem, executionTarget, executors, goalPreview, machineLabel, recommend, scopeLabel, proposalItems, selectionFor, type Directory, type ItemDraft, type SuggestedGoal } from "./goalDraft.ts";
import "./goals.css";

export function useDirectory() {
  const dots = useDots();
  const projects = useProjects();
  const machines = useMachines();
  const runtimes = useRuntimes();
  const workspaces = useWorkspaces();
  const queries = [dots, projects, machines, runtimes, workspaces];
  return {
    pending: queries.some((q) => q.isPending),
    error: queries.find((q) => q.error)?.error,
    dots: dots.data?.items ?? [],
    projects: projects.data?.items ?? [],
    machines: machines.data?.items ?? [],
    runtimes: runtimes.data?.items ?? [],
    workspaces: workspaces.data?.items ?? [],
  };
}

export function ItemFields({ item, earlier, d, change, owner, reassign = false }: {
  item: ItemDraft; earlier: ItemDraft[]; d: Directory; change: (item: ItemDraft) => void; owner: string; reassign?: boolean;
}) {
  const set = (patch: Partial<ItemDraft>) => change({ ...item, ...patch });
  const s = item.scope;
  const choice = s && recommend(d, s, selectionFor(item));
  const dot = choice?.dot;
  const ready = s && (s.kind === "materials" || executors(d, s, "read_only").length > 0 ||
    (dot?.permissionCeiling !== "read_only" && executors(d, s, "workspace_write").length > 0));
  const duties = [...new Set(d.dots.flatMap((x) => x.responsibility?.defaultDuty || []))];
  return (
    <FormRows>
      <SelectRow label="本次范围" hint="切换资源会清空本项草稿，避免夹带其他范围的资料。" ariaLabel="本次范围"
        value={s ? JSON.stringify(s.kind === "project" ? { kind: s.kind, projectId: s.projectId } : s) : ""}
        onChange={(v) => {
          const scope = v ? GoalScope.parse(JSON.parse(v)) : null;
          change(s ? blankItem(owner, scope) : { ...item, scope });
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
          hint="派发前必须有固定工作区。切换工作区会清空本项草稿。"
          onChange={(id) => change(blankItem(owner, { kind: "project", projectId: s.projectId, ...(id && { workspaceId: id }) }))}
          options={[{ value: "", label: "不指定 · 本单将无法派发" }, ...availableWorkspaces(d, s.projectId)
            .map((w) => ({ value: w.id, label: [w.branch, w.path, w.id].filter(Boolean).join(" · ") }))]} />
      )}
      {!s && item.description && <p className="goal-summary msg-text">{item.title} · {item.description}</p>}
      {s && <>
        {!!duties.length && <SelectRow label="默认职责" value={item.duty} onChange={(duty) => set({ duty })}
          options={[{ value: "", label: "不指定" }, ...duties.map((v) => ({ value: v, label: v }))]} />}
        <SelectRow label="调整负责人" ariaLabel="调整负责人" value={item.dotId} onChange={(dotId) => set({ dotId })}
          options={[{ value: "", label: reassign ? "明确选择新负责人" : "按范围和职责推荐" }, ...d.dots.filter((x) => x.role === "specialist" && !x.archivedAt).map((x) => ({
            value: x.id, label: [x.name, x.charter.split("\n")[0], x.id, candidateProblem(x, s, d)].filter(Boolean).join(" · "),
          }))]} />
        <div className="notice info goal-summary" aria-live="polite">
          <strong>{dot?.name ?? "待选择"} · {choice?.reason}</strong>
          <p>{scopeLabel(d, s)}</p>
          {dot && <p>不接事项 · {dot.responsibility?.exclusions || "未注明"}。未授权合并、发布、删除或外发。</p>}
          {!ready && <p>{executionTarget(d, s).blocked ?? "缺少符合权限的执行器，只能先建单。"}</p>}
          {dot && dot.brain.kind !== "api" && <p>该负责人的大脑不支持隔离对话。仍可登记任务，派发能力单独核对。</p>}
        </div>
        <TextRow label="交付项" hint={reassign ? "请重新填写标题" : "留空沿用目标标题"} maxLength={160} value={item.title} onChange={(title) => set({ title })} />
        <TextAreaRow label="具体要求与禁止事项" value={item.description} onChange={(description) => set({ description })} />
        <TextAreaRow label="验收清单" hint="每行一条，最多 20 条，每条最多 1000 字。" value={item.criteria} onChange={(criteria) => set({ criteria })} />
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
    mutationFn: (commandId: string) => api.post<SuggestedGoal>("/goals/preview", { commandId, prompt, ...(scope && { scope }) }),
    retry: false, gcTime: 0,
  });
  return <details className="fold">
    <summary>请总 Dot 建议分工</summary>
    <div className="fold-body goal-summary">
      <FormRows><TextAreaRow label="交给总 Dot 的要求" hint="只写允许共享的内容（最多 6000 字）。可先在下方选择范围，未选时需逐项指定。"
        value={prompt} onChange={(s) => { preview.reset(); setPrompt(s); }} /></FormRows>
      <Button disabled={preview.isPending || !prompt.trim() || prompt.length > 6000} onClick={() => { preview.reset(); setConfirm(crypto.randomUUID()); }}>生成建议</Button>
      <ConfirmDialog open={!!confirm} title="调用总 Dot 的模型？" confirmLabel="调用一次" confirmVariant="primary"
        pending={preview.isPending} error={preview.error} onCancel={() => { if (!preview.isPending) setConfirm(null); }}
        onConfirm={() => {
          if (confirm && !readOnly && !preview.isPending) preview.mutate(confirm, { onSuccess: () => setConfirm(null) });
        }}>
        <p>会向总 Dot 的 API 模型发送需求、范围类型和至多 50 位候选的名字、职责、示例与排除事项摘要，可能产生费用。不会创建任务单或启动执行器。</p>
      </ConfirmDialog>
      {preview.data && <>
        <strong>{preview.data.title}</strong>
        {preview.data.questions.map((q, i) => <p key={i}>待澄清 · {q}</p>)}
        {preview.data.items.map((x, i) => <p key={i} className="msg-text">{i + 1}. {x.title} · {x.description}</p>)}
        <Button viewOnly disabled={!preview.data.items.length} onClick={() => onApply(preview.data)}>替换当前草稿并调整</Button>
      </>}
    </div>
  </details>;
}

function GoalEditor({ owner, scope, close }: { owner: string; scope: GoalScope | null; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const d = useDirectory();
  const [title, setTitle] = useState("");
  const [items, setItems] = useState([blankItem(owner, scope)]);
  const [budget, setBudget] = useState("");
  const [strict, setStrict] = useState(false);
  const draft = goalPreview(d, title, items);
  const budgetUsd = Number(budget);
  const preview = !budget.trim() ? draft : draft && Number.isFinite(budgetUsd) && budgetUsd > 0
    ? { ...draft, budgetUsd, strictBudget: strict } : null;
  const [questions, setQuestions] = useState<string[]>([]);
  const proposalScope = items.length === 1 ? items[0]?.scope ?? null : null;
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
      const first = (res.result as { workOrderIds?: string[] } | null)?.workOrderIds?.[0];
      close();
      navigate(first ? links.workOrder(first) : links.workOrders());
    },
  });
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const changed = JSON.stringify(preview) !== JSON.stringify(confirmation) || !!d.error || version !== versions;
  return (
    <dialog className="dialog goal-editor" ref={dialog} aria-label="新建目标" onCancel={(e) => { e.preventDefault(); if (!create.isPending) close(); }}>
      <h2>新建目标</h2>
      <p className="muted">预览不派发任务。标题由各项共用，私有内容只填在对应的交付项。</p>
      {d.pending ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : <>
        {d.dots.some((x) => x.role === "chief" && x.brain.kind === "api") && (
          <Proposal key={JSON.stringify(proposalScope)} scope={proposalScope} onApply={(p) => {
            setTitle(p.title);
            setQuestions(p.questions);
            setItems(proposalItems(p, owner, proposalScope));
          }} />
        )}
        {questions.map((q, i) => <p className="notice" key={i}>请在具体要求里澄清 · {q}</p>)}
        <FormRows><TextRow label="目标标题" maxLength={160} value={title} onChange={setTitle} />
          <TextRow label="目标共享预算（美元）" value={budget} onChange={setBudget} hint="选填正数。所有交付项、修订和改派共享。预留无法截断已发出的计费调用。" />
          {!!budget.trim() && <PickRow label="严格限额（当前执行器无法保证上限，将禁止派发）" checked={strict} onChange={setStrict} />}
        </FormRows>
        {items.map((item, i) => <section key={i}>
          <h2>交付项 {i + 1}</h2>
          <ItemFields item={item} earlier={items.slice(0, i)} d={d} owner={owner} change={(v) => setItems(items.map((x, j) => j === i ? v : x))} />
        </section>)}
        <div className="goal-actions">
          <Button viewOnly disabled={items.length >= 16} onClick={() => setItems([...items, blankItem(owner)])}>添加交付项</Button>
          {items.length > 1 && <Button viewOnly onClick={() => setItems(items.slice(0, -1))}>移除最后一项</Button>}
        </div>
        {!preview && <p className="muted">请填写目标标题、范围、负责人、具体要求（最多 12000 字）和不重复的验收清单。</p>}
      </>}
      <div className="dialog-actions">
        <Button viewOnly onClick={close}>取消</Button>
        <Button viewOnly variant="primary" disabled={!preview || !!d.error} onClick={() => { create.reset(); setVersions(version); setConfirmation(preview); }}>核对目标</Button>
      </div>
      <ConfirmDialog open={!!confirmation} title={confirmation?.title} confirmLabel="确认创建任务单" confirmVariant="primary"
        confirmDisabled={changed} pending={create.isPending} error={create.error}
        onCancel={() => { if (!create.isPending) setConfirmation(null); }}
        onConfirm={() => { if (!changed && confirmation && !create.isPending) create.mutate(confirmation); }}>
        <p>只登记任务单。请在详情页确认接单，派发前还需单独确认执行器和权限，费用暂未知，沿用 Dot 与平台预算。</p>
        {questions.map((q, i) => <p className="notice" key={i}>请确认已澄清 · {q}</p>)}
        {confirmation?.budgetUsd && <p>共享预算 {confirmation.budgetUsd} 美元 · {confirmation.strictBudget ? "严格限额，当前无法派发" : "派发前预留，实际费用可能超过预留"}</p>}
        {confirmation?.items.map((x, i) => <section key={i} className="goal-summary">
          <strong>{i + 1}. {x.title} · {d.dots.find((o) => o.id === x.dotId)?.name} · {x.dotId}</strong>
          <p>{scopeLabel(d, x.scope)}</p>
          {x.allowMerge && <p>验收后允许本人另行批准合并，不会自动合并或发布。</p>}
          <p className="msg-text">{x.description}</p>
          <ul>{x.criteria.map((c, j) => <li key={j}>{c}</li>)}</ul>
          {!!x.dependsOn?.length && <p>等待第 {x.dependsOn.map((n) => n + 1).join("、")} 项</p>}
        </section>)}
        {changed && <p role="alert">候选或范围已变化，请返回重新核对。</p>}
      </ConfirmDialog>
    </dialog>
  );
}

export function GoalButton({ owner = "", scope = null }: { owner?: string; scope?: GoalScope | null }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button viewOnly onClick={() => setOpen(true)}>新建目标</Button>
    {open && <GoalEditor key={JSON.stringify([owner, scope])} owner={owner} scope={scope} close={() => setOpen(false)} />}
  </>;
}
