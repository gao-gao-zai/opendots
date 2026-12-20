// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { goalReport, WORK_ORDER_TERMINAL, type Dot, type GoalOrigin, type WorkOrder } from "@opendots/contracts";
import { useCommand, type CommandSpec } from "../../api/commands.ts";
import { useWorkOrder, useWorkOrders } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { Composer, PREVIEW_ONLY } from "../../components/Composer.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { GoalEditor, useDirectory } from "../work-orders/GoalButton.tsx";
import { useGoalDisconnected } from "../work-orders/GoalControls.tsx";
import { ManagedConversation } from "../work-orders/ManagedConversation.tsx";
import { Revise } from "../work-orders/ManagedPanel.tsx";
import { Reassign } from "../work-orders/Reassign.tsx";
import { scopeLabel } from "../work-orders/goalDraft.ts";
import { GoalTransfer } from "./GoalTransfer.tsx";
import { controlPreview, goalDraftKey, goalIntent, goalVersion, samePauseTarget, statusAnswer, type GoalIntent } from "./goalIntent.ts";

type Request = { intent: GoalIntent; text: string; version: string; complete?: () => void; fromChat?: boolean };
const labels = { pause: "暂停", resume: "恢复", cancel: "取消", extend: "追加任务", reassign: "改派",
  revise: "修订要求", query: "查看进度", clarify: "核对意图", chat: "隔离追问", config: "核对配置要求", create: "新建目标" };

export function GoalAction({ request, origin, orders, current, close, done }: {
  request: Request; origin: GoalOrigin; orders: WorkOrder[]; current: WorkOrder;
  close: () => void; done: (message: string, id?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const d = useDirectory();
  const stale = useGoalDisconnected();
  const { queryClient, api } = useServices();
  const { intent } = request;
  const m = current.managed!;
  const edit = intent.action === "revise" || intent.action === "reassign";
  const detail = useWorkOrder(edit ? current.id : null);
  const owner = d.dots.find(dot => dot.id === current.dotId);
  const report = goalReport(orders);
  const coordinator = d.dots.find(dot => dot.id === origin.dotId && dot.id === m.coordination?.coordinatorId &&
    dot.role === "chief" && dot.brain.kind === "api" && dot.model);
  const [requestId] = useState(() => crypto.randomUUID());
  const coordination = useMutation({
    retry: false,
    mutationFn: (receiptOnly: boolean) => api.post<{ result: string }>("/goals/coordinate", {
      commandId: requestId, receiptOnly, origin, generation: coordinator?.contextGeneration ?? 1,
      goalId: m.goalId, prompt: request.text,
      revisions: report!.rows.map(row => ({ workOrderId: row.id, revision: row.revision })),
    }),
  });
  const [frozenAt, setFrozenAt] = useState<number | null>(null);
  const versionChanged = frozenAt === null ? request.version !== goalVersion(orders) :
    !m.paused || m.revision !== frozenAt;
  const active = !WORK_ORDER_TERMINAL.includes(current.status);
  const control = "whole" in intent ? controlPreview(orders, current, intent) : edit && !m.paused ?
    controlPreview(orders, current, { action: "pause", whole: false }) : null;
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
    void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
  };
  const submit = useCommand((spec: CommandSpec) => spec, {
    reuseUnknownReceipt: true,
    onSuccess: res => {
      refresh();
      if (edit) {
        setFrozenAt((res.result as { revision: number }).revision);
        return;
      }
      done(intent.action === "resume" ? "恢复指令已生效，不自动重派。" :
        "已阻止新执行，在途任务正在停止。请在任务详情核对执行回执，已发生的变更不会撤销。", current.id);
    },
  });
  const whole = "whole" in intent && intent.whole;
  const pauseUpdated = versionChanged && intent.action === "pause" && samePauseTarget(request.version, orders);
  const unavailable = !report || (versionChanged && !pauseUpdated) || (stale && !["pause", "cancel"].includes(intent.action));
  return <dialog ref={dialog} className="dialog goal-editor" aria-label={labels[intent.action]}
    onCancel={event => { event.preventDefault(); if (!submit.isPending) close(); }}>
    <h2>{labels[intent.action]} · {whole ? "整个目标" : current.title}</h2>
    <p>{m.goalTitle} · {m.goalId} · 协调者 {d.dots.find(x => x.id === m.coordination?.coordinatorId)?.name ?? "未登记"}</p>
    {request.text && <p className="msg-text">本次输入 · {request.text}</p>}
    <ErrorBox error={submit.error ?? d.error ?? detail.error} />
    {report && intent.action === "query" && <p role="status">{statusAnswer(orders, request.text)} 仅查阅本机已有记录，未调用模型或启动任务。</p>}
    {!report ? <p role="alert">计划不完整，请刷新后核对全部交付项。</p> :
      <ol>{report.rows.map(row => {
        const o = orders.find(x => x.id === row.id)!;
        const selected = control?.affected.some(x => x.id === o.id);
        return <li key={row.id} className="goal-summary">
          <strong>{selected ? "本次涉及 · " : ""}<a className="link" href={links.workOrder(row.id)}>{row.title}</a></strong>
          {" · "}{row.id} · 第 {row.revision} 版 · {row.status} · 通过 {row.passed}/{row.total}
          <p>{d.dots.find(x => x.id === o.dotId)?.name} · {o.dotId} · {scopeLabel(d, o.managed!.scope)}</p>
          {!!o.managed!.dependsOn.length && <p>依赖 {o.managed!.dependsOn.join("、")}</p>}
          {o.managed!.agentId && <p><a className="link" href={links.agent(o.managed!.agentId)}>核对执行与停止回执</a></p>}
          {o.plan.map(step => <p key={step.id}>{step.title} · {step.status}</p>)}
        </li>;
      })}</ol>}
    {versionChanged && <p role="status">{pauseUpdated ? "版本已更新，成员未变。确认后暂停下列当前任务。" :
      frozenAt && m.revision < frozenAt ? "暂停已生效，正在更新版本…" : "任务状态或版本已变化，请关闭后重新核对。"}</p>}
    {stale && <p role="alert">实时更新已中断，恢复或转交前请先重连。</p>}
    {!unavailable && control && <>
      <p>{edit ? "先暂停原单。确认停止后才能修改或改派，关闭此窗口不会自动恢复。" :
        intent.action === "resume" ? "仅恢复符合条件的暂停项，不自动重派，也不批准待审动作。" :
        "阻止新执行并请求停止在途动作。已发出的操作仍需对账，保留历史和费用。"}</p>
      {intent.action === "cancel" && <p>一并取消涉及的未结束依赖项，保留已验收结果。</p>}
      <Button variant={intent.action === "cancel" ? "danger" : "primary"}
        disabled={submit.isPending || (!whole && !active)}
        onClick={() => submit.mutate(control.spec, { onError: refresh })}>
        {edit ? "确认暂停，继续核对" : "确认" + labels[intent.action] + (whole ? "整个目标" : "所选任务")}
      </Button>
    </>}
    {!unavailable && !control && !d.error && (d.pending ? <Loading /> : <>
      {intent.action === "extend" && <GoalTransfer d={d} orders={orders} origin={origin} request={intent.text}
        done={id => done("总 Dot 已接手协调，新单已登记，未派发执行器。", id)} />}
      {edit && !active && <p>任务已结束，不能再修改或改派。</p>}
      {active && edit && m.paused && <p>已暂停新执行。在途操作仍需核对，执行未停止时无法保存。</p>}
      {active && m.paused && intent.action === "revise" && (detail.data?.managed?.revision === m.revision ?
        <Revise wo={detail.data} m={m} initialDescription={intent.text || current.description}
          onSaved={() => done("修订已保存，恢复前仍保持暂停。", current.id)} /> : <Loading />)}
      {active && m.paused && intent.action === "reassign" &&
        <Reassign d={d} currentId={current.dotId} workOrderId={current.id} revision={m.revision} requested={intent.text}
          onSaved={request.complete} />}
      {intent.action === "chat" && coordinator && <section className="goal-summary">
        <strong>由总 Dot 协调这个目标</strong>
        <p>仅向「{coordinator.name}」的 API 模型发送上方输入、各项序号、版本、状态、依赖和验收数量。可能计费。只核对本目标或起草建议，不会改动任务。</p>
        <Button disabled={coordination.isPending || coordination.isSuccess ||
          orders.some(o => !!o.managed?.paused || !!o.managed?.blockedBy || !!o.managed?.changedHead)}
          onClick={() => coordination.mutate(coordination.isError)}>{coordination.isError ? "只核对原回执" : "确认请求总 Dot 一次"}</Button>
        {coordination.isError && <p role="alert">送达或结果未确认。可在此核对三分钟内的回执。关闭后再次发起可能重复计费。</p>}
        <ErrorBox error={coordination.error} />
        {coordination.data && <p className="msg-text" role="status">{coordination.data.result}</p>}
      </section>}
      {(intent.action === "chat" || intent.action === "config") && owner && <>
        <p>单独追问「{owner.name}」时，只会发送到该项的本版隔离会话。请在下方确认内容后发送。</p>
        <ManagedConversation dot={owner} workOrderId={current.id} m={m} initialText={request.text} onSent={request.complete}
          ready={active && !m.paused && !m.blockedBy} />
      </>}
    </>)}
    <div className="dialog-actions"><Button autoFocus viewOnly disabled={submit.isPending} onClick={close}>
      {intent.action === "extend" ? "不转交，保留原计划" : "关闭"}
    </Button></div>
  </dialog>;
}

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
  const [request, setRequest] = useState<Request | null>(null);
  const [choose, setChoose] = useState<{ complete: () => void } | null>(null);
  const [notice, setNotice] = useState<{ message: string; id?: string } | null>(null);
  const managed = (orders.data?.items ?? []).filter(o => o.managed && !o.managed.supersededBy);
  const options = managed.filter(o => o.dotId === dot.id || o.managed!.coordination?.coordinatorId === dot.id);
  const current = options.find(o => o.id === selected);
  const group = current ? managed.filter(o => o.managed!.goalId === current.managed!.goalId) : [];
  const origin = { dotId: dot.id, sessionId: dot.currentSessionId };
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
  const onSend = async (text: string, complete: () => void) => {
    if (newTask) {
      open({ action: "create", text: text.trim() }, text, complete);
      return PREVIEW_ONLY;
    }
    const intent = goalIntent(text, selected ? "existing" : "new");
    if (!selected && intent.action === "chat") return send(text);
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
      onSend={onSend} pending={pending} error={error ?? orders.error}
      controls={<>
        <select aria-label="继续原任务" value={newTask ? "new" : selected} style={{ maxWidth: "48%", minWidth: 0 }}
          disabled={pending || !!disabledReason}
          onChange={e => {
            const create = e.target.value === "new";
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
          {!current.managed!.paused && !WORK_ORDER_TERMINAL.includes(current.status) &&
            <Button size="sm" onClick={() => open({ action: "pause", whole: false })}>暂停</Button>}
        </>}
      </>}
      hint={notice ? <span role="status">{notice.message} {notice.id && <a className="link" href={links.workOrder(notice.id)}>查看任务</a>}
        {choose && <select aria-label="为本次指令选择任务" style={{ maxWidth: "100%" }} value="" onChange={event => {
          const target = options.find(o => o.id === event.target.value);
          const text = drafts.get(draftKey);
          if (!target || !text) return;
          const scope = managed.filter(o => o.managed!.goalId === target.managed!.goalId);
          setSelected(target.id);
          setNotice(null);
          setChoose(null);
          setRequest({ intent: goalIntent(text), text, version: goalVersion(scope), complete: choose.complete, fromChat: true });
        }}>
          <option value="">选择并核对，不直接执行</option>
          {options.map(o => <option key={o.id} value={o.id}>{o.managed!.goalTitle} · {o.title} · {o.id}</option>)}
        </select>}
      </span>
        : current ? <Scope order={current} /> : undefined} />
    {request?.intent.action === "create" && <GoalEditor owner={dot.role === "chief" ? "" : dot.id}
      scope={null} origin={origin} request={request.intent.text} close={close} onSaved={request.complete} />}
    {request && request.intent.action !== "create" && current && <GoalAction request={request}
      origin={origin} current={current} orders={group} close={close} done={done} />}
  </>;
}
