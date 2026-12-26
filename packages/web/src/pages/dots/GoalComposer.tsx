// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { WORK_ORDER_TERMINAL, type Dot, type WorkOrder } from "@opendots/contracts";
import { useWorkOrders } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { Composer, PREVIEW_ONLY } from "../../components/Composer.tsx";
import { links } from "../../lib/router.ts";
import { GoalEditor, useDirectory } from "../work-orders/GoalButton.tsx";
import { scopeLabel } from "../work-orders/goalDraft.ts";
import type { GoalRequest } from "./GoalAction.tsx";
import { LazyGoalAction } from "./LazyGoalAction.tsx";
import { goalDraftKey, goalFollowUp, goalIntent, goalVersion, type GoalIntent } from "./goalIntent.ts";
import { useGoalStop } from "./useGoalStop.ts";

function Scope({ order }: { order: WorkOrder }) {
  const d = useDirectory();
  return <span className="goal-summary">{d.dots.find(x => x.id === order.dotId)?.name} · {order.dotId} · 第 {order.managed!.revision} 版 · {scopeLabel(d, order.managed!.scope)}</span>;
}

export function GoalComposer({ dot, pending, error, send, disabledReason }: {
  dot: Dot; pending: boolean; error: unknown; send: (text: string) => Promise<unknown>; disabledReason: string | null;
}) {
  const orders = useWorkOrders({});
  const [selected, setSelected] = useState("");
  const [newTask, setNewTask] = useState(false);
  const [drafts] = useState(() => new Map<string, string>());
  const [request, setRequest] = useState<GoalRequest | null>(null);
  const [choose, setChoose] = useState<{ complete: () => void } | null>(null);
  const [notice, setNotice] = useState<{ message: string; id?: string } | null>(null);
  const managed = (orders.data?.items ?? []).filter(o => o.managed && !o.managed.supersededBy);
  const options = managed.filter(o => o.dotId === dot.id || o.managed!.coordination?.coordinatorId === dot.id);
  const current = options.find(o => o.id === selected);
  const group = current ? managed.filter(o => o.managed!.goalId === current.managed!.goalId) : [];
  const origin = { dotId: dot.id, sessionId: dot.currentSessionId };
  const stop = useGoalStop(JSON.stringify([dot.id, dot.currentSessionId, dot.contextGeneration ?? 1]));
  const draftKey = goalDraftKey(dot.id, dot.currentSessionId, dot.contextGeneration ?? 1, newTask ? "new" : selected, current);
  const open = (intent: GoalIntent, text = "", complete?: () => void) => {
    setNotice(null);
    setRequest({ intent, text, version: goalVersion(group), complete });
  };
  const close = () => {
    if (request?.fromChat) setSelected("");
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
      if (orders.isPending || orders.error) {
        setNotice({ message: "任务列表尚未就绪，请稍后再查。未发送消息。" });
        return PREVIEW_ONLY;
      }
      if (!selected && target && options.every(o => o.managed!.goalId === target.managed!.goalId)) {
        const scope = managed.filter(o => o.managed!.goalId === target.managed!.goalId);
        setSelected(target.id);
        setRequest({ intent, text, version: goalVersion(scope), fromChat: true });
        return PREVIEW_ONLY;
      }
      if (!selected && !target) {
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
    open(intent, text, complete);
    return PREVIEW_ONLY;
  };
  return <>
    <Composer key={draftKey} initialText={drafts.get(draftKey)}
      onDraftChange={(value, submitted) => {
        if (submitted !== undefined && drafts.get(draftKey) !== submitted) return;
        setChoose(null);
        if (value) { drafts.set(draftKey, value); setNotice(null); }
        else drafts.delete(draftKey);
      }}
      placeholder={newTask ? "描述受管任务，发送后先核对范围和负责人" :
        current ? "查询进度、先别继续、恢复、取消、修改、改派或追加" : "给 " + dot.name + " 发消息、查进度或描述新任务"}
      disabledReason={disabledReason ?? (selected && !current ? "原任务已变化，请重新选择" : null)}
      onSend={onSend} pending={pending || stop.isPending} error={error ?? stop.error ?? orders.error}
      controls={<>
        <select aria-label="继续原任务" value={newTask ? "new" : selected} style={{ maxWidth: "48%", minWidth: 0 }}
          disabled={pending || stop.isPending || !!disabledReason}
          onChange={e => {
            const create = e.target.value === "new";
            stop.reset();
            setNewTask(create);
            setSelected(create ? "" : e.target.value);
            setChoose(null);
            setNotice(null);
            setRequest(null);
          }}>
          <option value="">普通对话</option>
          <option value="new">受管新任务 · 先预览</option>
          {selected && !current && <option value={selected}>原任务已变化</option>}
          {options.map(o => <option key={o.id} value={o.id}>{o.managed!.goalTitle} · {o.title} · {o.id}</option>)}
        </select>
        {current && <>
          <Button viewOnly size="sm" onClick={() => open({ action: "query" })}>计划</Button>
          <Button size="sm" onClick={() => open({ action: "extend", text: "" })}>追加</Button>
          {(!current.managed!.paused || stop.isError) && !WORK_ORDER_TERMINAL.includes(current.status) &&
            <Button size="sm" disabled={stop.isPending} onClick={() => void pause(current)}>{stop.isError ? "核对原停止回执" : "暂停"}</Button>}
        </>}
      </>}
      hint={notice ? <span role="status">{notice.message} {notice.id && <a className="link" href={links.workOrder(notice.id)}>查看任务</a>}
        {choose && <select aria-label="为本次指令选择任务" style={{ maxWidth: "100%" }} value="" onChange={event => {
          const target = options.find(o => o.id === event.target.value);
          const text = drafts.get(draftKey);
          if (!target || !text) return;
          drafts.set(goalDraftKey(dot.id, dot.currentSessionId, dot.contextGeneration ?? 1, target.id, target), text);
          drafts.delete(draftKey);
          setSelected(target.id);
          setNotice({ message: "已选中本次任务。请再次发送原指令；明确停止会直接经平台生效。", id: target.id });
          setChoose(null);
        }}>
          <option value="">先选择对应任务</option>
          {options.map(o => <option key={o.id} value={o.id}>{o.managed!.goalTitle} · {o.title} · {o.id}</option>)}
        </select>}
      </span>
        : current ? <Scope order={current} /> : undefined} />
    {request?.intent.action === "create" && <GoalEditor owner={dot.role === "chief" ? "" : dot.id}
      scope={null} origin={origin} request={request.intent.text} close={close} onSaved={request.complete} />}
    {request && request.intent.action !== "create" && current && <LazyGoalAction request={request}
      origin={origin} current={current} orders={group} close={close} done={done} />}
  </>;
}
