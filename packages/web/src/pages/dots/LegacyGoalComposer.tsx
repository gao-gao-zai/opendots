// SPDX-License-Identifier: GPL-3.0-or-later
import { useId, useRef, useState } from "react";
import { naturalExact, naturalCandidates, naturalOperation, sha256Hex, WORK_ORDER_TERMINAL, type Dot, type WorkOrder } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { type WorkOrderSummary, type WorkOrderSummaryPage, goalWorkOrdersKey } from "../../api/workOrderSummary.ts";
import type { ListPage } from "../../api/keys.ts";
import { useGoalWorkOrders, useWorkOrderSummary } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { Icon } from "../../components/icons.tsx";
import { Composer, PREVIEW_ONLY } from "../../components/Composer.tsx";
import { links } from "../../lib/router.ts";
import { GoalEditor, useDirectory } from "../work-orders/GoalButton.tsx";
import { scopeLabel } from "../work-orders/goalDraft.ts";
import type { GoalRequest } from "./GoalAction.tsx";
import { LazyGoalAction } from "./LazyGoalAction.tsx";
import { goalDraftKey, goalFollowUp, goalIntent, scopedIntent, goalVersion, type GoalIntent } from "./goalIntent.ts";
import { useGoalStop } from "./useGoalStop.ts";
import "./goalPicker.css";

function Scope({ order }: { order: WorkOrder }) {
  const d = useDirectory();
  return <span className="goal-summary">{d.dots.find(x => x.id === order.dotId)?.name} · {order.dotId} · 第 {order.managed!.revision} 版 · {scopeLabel(d, order.managed!.scope)}</span>;
}

export function LegacyGoalComposer({ dot, pending, error, send, disabledReason }: {
  dot: Dot; pending: boolean; error: unknown; send: (text: string) => Promise<unknown>; disabledReason: string | null;
}) {
  const { api, queryClient } = useServices();
  const [selected, setSelected] = useState("");
  const [selectedGoal, setSelectedGoal] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [search, setSearch] = useState("");
  const [cursor, setCursor] = useState<string>();
  // A hidden filter must not narrow the task candidates used by a chat instruction.
  const filtered = expanded && !!(cursor || search);
  const summaries = useWorkOrderSummary({
    purpose: "composer", owner: dot.id, q: expanded ? search : "", cursor: expanded ? cursor : undefined, limit: 40,
  });
  const orders = useGoalWorkOrders(selectedGoal);
  const loadGoal = (goalId: string) => queryClient.fetchQuery({ queryKey: goalWorkOrdersKey(goalId), queryFn: () => api.get<ListPage<WorkOrder>>("/work-orders", { managed: 1, view: "goal", goalId }) });
  const [newTask, setNewTask] = useState(false);
  const [drafts] = useState(() => new Map<string, string>());
  const [request, setRequest] = useState<GoalRequest | null>(null);
  const [choose, setChoose] = useState<{ complete: () => void; items?: WorkOrderSummary[] } | null>(null);
  const [explicitChoice, setExplicitChoice] = useState<{ id: string; text: string } | null>(null);
  const routing = useRef(0);
  const originKey = JSON.stringify([dot.id, dot.currentSessionId, dot.contextGeneration ?? 1]);
  const liveOrigin = useRef(originKey); liveOrigin.current = originKey;
  const [notice, setNotice] = useState<{ message: string; id?: string } | null>(null);
  const managed = (orders.error ? [] : orders.data?.items ?? []).filter(o => o.managed && o.managed.goalId === selectedGoal && !o.managed.supersededBy);
  const options = summaries.error ? [] : summaries.data?.items ?? [];
  const current = managed.find(o => o.id === selected && (o.dotId === dot.id || o.managed!.coordination?.coordinatorId === dot.id));
  const group = current ? managed : [];
  const targetLabel = newTask ? "新建 · 先预览" : selected ? current?.title ?? "正在核对原任务" : null;
  const origin = { dotId: dot.id, sessionId: dot.currentSessionId };
  const stop = useGoalStop(JSON.stringify([dot.id, dot.currentSessionId, dot.contextGeneration ?? 1]));
  const draftKey = goalDraftKey(dot.id, dot.currentSessionId, dot.contextGeneration ?? 1, newTask ? "new" : selected, current);
  const open = (intent: GoalIntent, text = "", complete?: () => void) => {
    setNotice(null);
    setRequest({ intent, text, version: goalVersion(group), complete });
  };
  const close = () => {
    if (request?.fromChat) { setSelected(""); setSelectedGoal(null); }
    setRequest(null);
  };
  const done = (message: string, id?: string) => { request?.complete?.(); setRequest(null); setNotice({ message, id }); };
  const pause = async (target: typeof current, complete?: () => void) => {
    if (!target) return;
    setRequest(null);
    setNotice({ message: "正在提交停止指令，尚未取得平台回执。", id: target.id });
    try {
      const result = await stop.pause(target, managed.filter(o => o.managed!.goalId === target.managed!.goalId));
      complete?.();
      setNotice({ message: result.message, id: target.id });
    } catch {
      setNotice({ message: "停止指令尚未确认。请保留原任务并重试，原命令编号会复用；也可到任务详情核对。", id: target.id });
    }
  };
  const onSend = async (text: string, complete: () => void) => {
    if (newTask) {
      open({ action: "create", text: text.trim() }, text, complete);
      return PREVIEW_ONLY;
    }
    const followUp = selected ? goalFollowUp(text) : null;
    const intent = followUp?.intent ?? goalIntent(text, "new");
    const operation = naturalOperation(text, selected ? "existing" : "new");
    const addressed = <T extends { id: string; title: string },>(items: readonly T[]) =>
      naturalCandidates(items.map(item => ({ ...item, code: sha256Hex(JSON.stringify(item.id)).slice(0, 8).toUpperCase() })), operation?.address ?? "");
    if (current && operation?.address && !naturalExact({ ...current, code: sha256Hex(JSON.stringify(current.id)).slice(0, 8).toUpperCase() }, operation.address) && !(explicitChoice?.id === current.id && explicitChoice.text === text)) {
      setNotice({ message: "本次对象与当前任务不一致，未执行操作。请明确选择本次任务。" });
      return PREVIEW_ONLY;
    }
    if (!selected && operation) {
      const ticket = ++routing.current;
      const valid = () => ticket === routing.current && liveOrigin.current === originKey;
      try {
        let page = await api.get<WorkOrderSummaryPage>("/work-orders", { managed: 1, view: "summary", purpose: "composer", owner: dot.id, q: operation.address, limit: 40 });
        if (!valid()) return PREVIEW_ONLY;
        let matches = addressed(page.items);
        if (!page.nextCursor && matches.length === 1 && (!operation.address || naturalExact(matches[0]!, operation.address))) {
          const target = matches[0]!;
          const scope = (await loadGoal(target.managed.goalId)).items;
          if (!valid()) return PREVIEW_ONLY;
          const detail = scope.find(w => w.id === target.id && w.managed?.revision === target.managed.revision && !w.managed.supersededBy &&
            (w.dotId === dot.id || w.managed.coordination?.coordinatorId === dot.id));
          if (!detail) throw new Error("原任务已变化");
          const preview: GoalIntent = operation.action === "status" || operation.action === "evidence" ? { action: "query" } :
            operation.action === "change" ? (["revise", "extend", "reassign"].includes(intent.action) ? intent : { action: "revise", text: operation.text }) : { action: operation.action, whole: operation.whole };
          setSelectedGoal(target.managed.goalId); setSelected(target.id);
          setRequest({ intent: preview, text, version: goalVersion(scope), fromChat: true, complete });
          return PREVIEW_ONLY;
        }
        if (!matches.length) {
          page = await api.get<WorkOrderSummaryPage>("/work-orders", { managed: 1, view: "summary", purpose: "composer", owner: dot.id, limit: 40 });
          if (!valid()) return PREVIEW_ONLY;
          matches = addressed(page.items);
          // No fuzzy success after a failed lookup. The user deliberately picks
          // a visible candidate, and sends the retained input again.
          setChoose({ complete, items: page.items });
          setNotice({ message: "未精确匹配。请选择本次任务，再核对原指令；未执行操作。" });
        } else {
          setChoose({ complete, items: matches });
          setNotice({ message: "尚未精确匹配或存在多个候选。请选择本次任务，不会自动选择最近一项。" });
        }
      } catch {
        if (valid()) setNotice({ message: "任务或授权尚未核实，请重新查询。原文仍保留，未执行操作。" });
      }
      return PREVIEW_ONLY;
    }
    if (!selected && intent.action === "chat") return send(text);
    if (current && followUp?.stop) {
      setRequest(null);
      setNotice({ message: "正在提交停止指令，尚未取得平台回执。", id: current.id });
      try {
        const result = await stop.pause(current, group, followUp.stop.whole);
        if (intent.action === "pause") {
          complete();
          setNotice({ message: result.message, id: current.id });
        } else {
          setNotice(null);
          setRequest({ intent, text, version: goalVersion(group), pausedRevision: result.revision, complete });
        }
      } catch {
        setNotice({ message: "停止指令尚未确认。尚未提交修订或发送模型消息；请在原任务重试以核对原回执。", id: current.id });
      }
      return PREVIEW_ONLY;
    }
    if (intent.action === "query") {
      const target = options[0];
      const preview = scopedIntent(intent, text);
      if (summaries.isPending || summaries.error) {
        setNotice({ message: "任务列表尚未就绪，请稍后再查。未发送消息。" });
        return PREVIEW_ONLY;
      }
      if (!selected && target && (preview.action === "query" || options.length === 1) && !filtered && !summaries.data?.nextCursor && options.every(o => o.managed.goalId === target.managed.goalId)) {
        try {
          const scope = (await loadGoal(target.managed.goalId)).items;
          setSelectedGoal(target.managed.goalId);
          setSelected(target.id);
          setRequest({ intent: preview, text, version: goalVersion(scope), fromChat: true, complete });
        } catch { setNotice({ message: "关联任务尚未核实，请刷新后重试。未发送消息。" }); }
        return PREVIEW_ONLY;
      }
      if (!selected && !target && !filtered) {
        setNotice({ message: "当前助手没有可核对的受管任务，未查到相应证据。没有调用模型或启动任务。" });
        return PREVIEW_ONLY;
      }
    }
    if (intent.action === "clarify" || (!current && intent.action !== "create")) {
      setChoose(intent.action !== "clarify" && options.length > 0 ? { complete } : null);
      setNotice({ message: intent.action === "clarify" ?
        intent.message ?? "未发送。请只写一项操作，或通过任务详情核对。示例、引文与混合指令不能直接执行。" :
        intent.action === "config" ? (options.length ? "未发送。请先选择对应任务，再到该任务的本版隔离会话核对配置要求。" :
          "未发送。当前助手没有可选任务。请从对应任务的本版隔离会话核对配置要求。") :
        options.length ? "未发送。选择本次指令要核对的任务。" : "没有可用任务。可先新建目标，尚未发送原文。" });
      return PREVIEW_ONLY;
    }
    open(scopedIntent(intent, text), text, complete);
    return PREVIEW_ONLY;
  };
  return <>
    <Composer key={draftKey} initialText={drafts.get(draftKey)}
      onDraftChange={(value, submitted) => {
        if (submitted !== undefined && drafts.get(draftKey) !== submitted) return;
        ++routing.current;setChoose(null);
        if (value) { drafts.set(draftKey, value); setNotice(null); }
        else drafts.delete(draftKey);
      }}
      placeholder={newTask ? "描述受管任务，发送后先核对范围和负责人" :
        current ? "查询进度、先别继续、恢复、取消、修改、改派或追加" : "给 " + dot.name + " 发消息、查进度或描述新任务"}
      disabledReason={disabledReason ?? (selected && !current ? "原任务已变化，请重新选择" : null)}
      onSend={onSend} pending={pending || stop.isPending} error={error ?? stop.error ?? orders.error ?? (expanded ? summaries.error : null)}
      controls={<>
        <button type="button" ref={toggle} className="btn btn-sm btn-ghost goal-picker-toggle"
          aria-expanded={expanded} aria-controls={panelId}
          title={current ? `${current.title} · ${current.id}` : undefined}
          onClick={() => setExpanded(value => !value)}>
          <Icon name="clipboard" size="sm" />
          任务
          {targetLabel && <span className="goal-picker-target">· {targetLabel}</span>}
          <Icon name="chevDown" size="sm" />
        </button>
        <div id={panelId} hidden={!expanded} className="goal-picker" role="group" aria-label="任务操作"
          onKeyDown={e => {
            if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            e.stopPropagation();
            setExpanded(false);
            toggle.current?.focus();
          }}>
          <div className="goal-picker-fields">
            <input type="search" aria-label="搜索受管任务" placeholder="搜索已有任务" maxLength={256} value={search}
              onChange={e => { setSearch(e.target.value); setCursor(undefined); }} />
            <select aria-label="继续原任务" value={newTask ? "new" : selected}
              disabled={pending || stop.isPending || !!disabledReason}
              onChange={e => {
                const create = e.target.value === "new";
                ++routing.current;setExplicitChoice(null);stop.reset();
                setNewTask(create);
                setSelected(create ? "" : e.target.value);
                setSelectedGoal(create ? null : options.find(o => o.id === e.target.value)?.managed.goalId ?? null);
                setChoose(null);
                setNotice(null);
                setRequest(null);
              }}>
              <option value="">普通对话</option>
              <option value="new">受管新任务 · 先预览</option>
              {selected && !options.some(o => o.id === selected) && <option value={selected}>{current?.title ?? "正在核对原任务"}</option>}
              {options.map(o => <option key={o.id} value={o.id}>{o.managed!.goalTitle} · {o.title} · {o.id}</option>)}
            </select>
          </div>
          {(search || cursor || summaries.data?.nextCursor || summaries.error) && <div className="goal-picker-row">
            {summaries.error ? <Button viewOnly size="sm" onClick={() => { setCursor(undefined); void summaries.refetch(); }}>重读任务</Button>
              : <span className="muted small" role="status">{summaries.isPending ? "查找中…" : !options.length ? "没有匹配的任务" : `共 ${summaries.data.total} 项 · 按建单时间排序`}</span>}
            {cursor && <Button viewOnly size="sm" onClick={() => setCursor(undefined)}>第一页</Button>}
            {summaries.data?.nextCursor && <Button viewOnly size="sm" onClick={() => setCursor(summaries.data!.nextCursor!)}>更多任务</Button>}
          </div>}
          {current && <div className="goal-picker-row">
            <Button viewOnly size="sm" onClick={() => open({ action: "query" })}>计划</Button>
            <Button size="sm" onClick={() => open({ action: "extend", text: "" })}>追加</Button>
            {(!current.managed!.paused || stop.isError) && !WORK_ORDER_TERMINAL.includes(current.status) &&
              <Button size="sm" disabled={stop.isPending} onClick={() => void pause(current)}>{stop.isError ? "核对原停止回执" : "暂停"}</Button>}
          </div>}
        </div>
      </>}
      hint={notice ? <span role="status">{notice.message} {notice.id && <a className="link" href={links.workOrder(notice.id)}>查看任务</a>}
        {choose && <select aria-label="为本次指令选择任务" style={{ maxWidth: "100%" }} value="" onChange={async event => {
          const target = (choose.items ?? options).find(o => o.id === event.target.value);
          const text = drafts.get(draftKey);
          if (!target || !text) return;
          const choiceTicket = ++routing.current;
          let detail: WorkOrder | undefined;
          try { detail = (await loadGoal(target.managed.goalId)).items.find(o => o.id === target.id); }
          catch { setNotice({ message: "关联任务尚未核实，请重试。原文仍保留。" }); return; }
          if (!detail || choiceTicket !== routing.current || liveOrigin.current !== originKey) return;
          drafts.set(goalDraftKey(dot.id, dot.currentSessionId, dot.contextGeneration ?? 1, target.id, detail), text);
          setSelectedGoal(target.managed.goalId);
          setExplicitChoice({ id: target.id, text });
          drafts.delete(draftKey);
          setSelected(target.id);
          setNotice({ message: "已选中本次任务。请再次发送原指令；明确停止会直接经平台生效。", id: target.id });
          setChoose(null);
        }}>
          <option value="">先选择对应任务</option>
          {(choose.items ?? options).map(o => <option key={o.id} value={o.id}>{o.managed!.goalTitle} · {o.title} · {o.id}</option>)}
        </select>}
      </span>
        : current && expanded ? <Scope order={current} /> : undefined} />
    {request?.intent.action === "create" && <GoalEditor owner={dot.role === "chief" ? "" : dot.id}
      scope={null} origin={origin} request={request.intent.text} close={close} onSaved={request.complete} />}
    {request && request.intent.action !== "create" && current && <LazyGoalAction request={request}
      origin={origin} current={current} orders={group} close={close} done={done} />}
  </>;
}
