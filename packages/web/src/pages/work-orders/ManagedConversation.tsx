// SPDX-License-Identifier: GPL-3.0-or-later
import { lazy, Suspense, useEffect, useState } from "react";
import { useWorkOrders } from "../../api/queries.ts";
import { goalIntent, goalVersion, type GoalIntent } from "../dots/goalIntent.ts";
import { useQuery } from "@tanstack/react-query";
import { ManagedMemoryAction, type Dot, type ManagedContextView, type ManagedMemory, type ManagedOrder } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { Composer, PREVIEW_ONLY } from "../../components/Composer.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, SelectRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { links } from "../../lib/router.ts";

const GoalAction = lazy(() => import("../dots/GoalComposer.tsx").then(module => ({ default: module.GoalAction })));

const layers = { task: "本版任务", resource: "项目或设备", personal: "个人偏好", role: "职责约定" };
const statusText = {
  queued: "等待发送，重启后将重新核对权限",
  started: "本轮已开始，等待回执",
  unknown: "未取得回复，请核对用量后再试。不会自动重发",
  skipped: "没有开始记录，未排队",
};
const kinds = { user: "你", report: "执行报告", summary: "摘要", reply: "负责人", wake: "平台" };

function MemoryEditor({ source, change, pending }: {
  source?: ManagedMemory; change: (action: ManagedMemoryAction) => Promise<unknown>; pending: boolean;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [layer, setLayer] = useState<ManagedMemory["layer"]>(source ? "role" : "task");
  const [open, setOpen] = useState(false);
  const parsed = ManagedMemoryAction.safeParse(source ? { kind: "share", sourceId: source.id, sourceVersion: source.version, layer, title, body, confirmed: true }
    : { kind: "save", layer, title, body });
  const save = () => {
    if (!parsed.success || pending) return;
    void change(parsed.data).then(() => { setOpen(false); setTitle(""); setBody(""); }, () => setOpen(false));
  };
  return <details className="fold">
    <summary>{source ? "另存为跨范围记忆" : "记录一条记忆"}</summary>
    <div className="fold-body">
      <FormRows>
        <SelectRow label="可见范围" value={layer} onChange={setLayer}
          hint={source ? "请重新撰写，去掉私有信息。该 Dot 在其他项目中也可使用副本。" : "资料任务的资源范围只包含本单。"}
          options={source ? [{ value: "role", label: layers.role }, { value: "personal", label: layers.personal }]
            : [{ value: "task", label: layers.task }, { value: "resource", label: layers.resource }]} />
        <TextRow label="记忆标题" maxLength={160} value={title} onChange={setTitle} />
        <TextAreaRow label="内容" hint="最多 8192 字" value={body} onChange={setBody} />
      </FormRows>
      <Button disabled={!parsed.success || pending} onClick={() => source ? setOpen(true) : save()}>{source ? "预览共享内容" : "保存记忆"}</Button>
      <ConfirmDialog open={open} title={"共享到此 Dot 的" + layers[layer]} confirmLabel="确认另存" pending={pending}
        confirmVariant="primary" onCancel={() => setOpen(false)} onConfirm={save}>
        <p>其他项目中的此 Dot 将能读取下面的副本。删除来源也会撤销共享副本。</p>
        <strong>{title}</strong><p className="msg-text">{body}</p>
      </ConfirmDialog>
    </div>
  </details>;
}

function EditMemory({ entry, context, change, pending }: {
  entry: ManagedMemory; context: ManagedContextView; change: (a: ManagedMemoryAction) => Promise<unknown>; pending: boolean;
}) {
  const { api } = useServices();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(entry.title);
  const [body, setBody] = useState(entry.body);
  const { id, version } = entry;
  const history = useQuery({
    queryKey: ["managed-memory", context.sessionId, id, version],
    enabled: open && version > 1, gcTime: 0, retry: false,
    queryFn: () => api.get<Pick<ManagedMemory, "version" | "title" | "body">[]>(
      "/dots/" + encodeURIComponent(context.dotId) + "/managed-context",
      { workOrderId: context.workOrderId, revision: context.revision, sessionId: context.sessionId, history: id }),
  });
  const [confirm, setConfirm] = useState<ManagedMemoryAction | null>(null);
  const parsed = ManagedMemoryAction.safeParse({ kind: "edit", id, version, title, body });
  const previous = confirm?.kind === "restore" ? history.data?.find(v => v.version === confirm.from) : undefined;
  return <details className="fold" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>编辑与历史 · 第 {version} 版</summary>
    {open && <div className="fold-body">
      <FormRows>
        <TextRow label="记忆标题" value={title} onChange={setTitle} maxLength={160} />
        <TextAreaRow label="记忆正文" value={body} onChange={setBody} />
      </FormRows>
      <Button disabled={pending || !parsed.success || (title === entry.title && body === entry.body)}
        onClick={() => { if (parsed.success) setConfirm(parsed.data); }}>核对修改</Button>
      <p>保留最近 20 个旧版本。恢复会生成新版本。</p>
      <ErrorBox error={history.error} />
      {!history.error && history.data?.map(v => <details key={v.version}>
        <summary>第 {v.version} 版 · {v.title}</summary>
        <p className="msg-text">{v.body}</p>
        <Button disabled={pending} onClick={() => setConfirm({ kind: "restore", id, version, from: v.version })}>恢复此版本</Button>
      </details>)}
      <ConfirmDialog open={!!confirm} title={"更新" + layers[entry.layer] + "记忆"} confirmLabel="确认保存" pending={pending}
        onCancel={() => setConfirm(null)} onConfirm={() => { if (confirm) void change(confirm).then(() => setConfirm(null), () => setConfirm(null)); }}>
        {entry.sourceId && <p>其他项目中的此 Dot 也能使用该副本。请去除私有资料。</p>}
        <strong>{previous?.title ?? title}</strong><p className="msg-text">{previous?.body ?? body}</p>
      </ConfirmDialog>
    </div>}
  </details>;
}

export function ManagedConversation({ dot, workOrderId, m, ready, initialText, onSent }: {
  dot: Dot; workOrderId: string; m: ManagedOrder; ready: boolean; initialText?: string; onSent?: () => void;
}) {
  const [open, setOpen] = useState(initialText !== undefined);
  const orders = useWorkOrders({}, open);
  const group = (orders.data?.items ?? []).filter(o => o.managed?.goalId === m.goalId && !o.managed.supersededBy);
  const current = group.find(o => o.id === workOrderId && o.managed!.revision === m.revision);
  const [request, setRequest] = useState<{ text: string; intent: GoalIntent; version: string; complete: () => void } | null>(null);
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [removeId, setRemoveId] = useState<string | null>(null);
  const { api } = useServices();
  const readOnly = useReadOnly();
  const address = { workOrderId, revision: m.revision };
  const path = "/dots/" + encodeURIComponent(dot.id);
  const generation = dot.contextGeneration ?? 1;
  const context = useQuery({
    queryKey: ["managed-context", dot.id, generation, workOrderId, m.revision],
    queryFn: async () => {
      const v = await api.get<ManagedContextView>(path + "/managed-context", address);
      if (v.dotId !== dot.id || v.workOrderId !== workOrderId || v.revision !== m.revision || v.goalId !== m.goalId || v.generation !== generation)
        throw new Error("会话范围已经更新，请刷新任务详情");
      return v;
    },
    enabled: open && !readOnly, gcTime: 0, retry: false, refetchInterval: open && ready ? 5000 : false,
  });
  const session = context.data?.sessionId;
  // Seed the preview only once, even if search, reconnection or a new
  // authorization later remounts the composer under a different session.
  const [drafts] = useState(() => new Map<string, string>());
  const [seed, setSeed] = useState(initialText);
  useEffect(() => {
    if (!session || !seed) return;
    if (!drafts.has(session)) drafts.set(session, seed);
    setSeed(undefined);
  }, [session, seed, drafts]);
  const results = useQuery({
    queryKey: ["managed-search", session, search],
    enabled: open && !readOnly && !!search && !!session, gcTime: 0, retry: false,
    queryFn: async () => {
      const v = await api.get<ManagedContextView>(path + "/managed-context", { ...address, q: search });
      if (v.sessionId !== session) throw new Error("当前会话已变化，请刷新");
      return v.memories;
    },
    refetchInterval: open && ready ? 5000 : false,
  });
  const reload = () => {
    void context.refetch();
    if (session && search) void results.refetch();
  };
  const target = { ...address, sessionId: context.data?.sessionId };
  const send = useCommand((text: string) => ({ method: "POST", path: path + "/messages", body: { text, managed: target } }), { reuseUnknownReceipt: true, onSuccess: reload });
  const followUp = async (text: string, complete: () => void) => {
    setNotice("");
    const intent = goalIntent(text);
    if (intent.action === "chat" || intent.action === "query") {
      const result = await send.mutateAsync(text);
      onSent?.();
      return result;
    }
    if (!current || orders.error || intent.action === "clarify" || intent.action === "create") {
      setNotice(!current || orders.error ? "当前计划尚未核实，请刷新任务后重试。" :
        "未发送。请明确一项操作。新建目标请从 Dot 页单独发起。");
      return PREVIEW_ONLY;
    }
    setRequest({ text, intent, version: goalVersion(group), complete });
    return PREVIEW_ONLY;
  };
  const memory = useCommand((action: ManagedMemoryAction) => ({ method: "POST", path: path + "/managed-context", body: { ...target, action } }), {
    reuseUnknownReceipt: true,
    onSuccess: () => { setRemoveId(null); reload(); },
  });
  if (readOnly) return <p>解锁后才能查看本次会话。</p>;
  const v = context.error ? undefined : context.data;
  const memories = search ? results.error ? [] : (results.data ?? []) : v?.memories ?? [];
  const remove = memories.find((entry) => entry.id === removeId);
  return <details className="fold" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>本版隔离会话与记忆</summary>
    {open && <div className="fold-body goal-summary">
      <p>仅展示当前授权范围内最近 100 条已送达消息和 100 条记忆。修订或变更授权后会切换会话。</p>
      <label>搜索本范围记忆 <input type="search" maxLength={256} value={search} onChange={e => setSearch(e.target.value)} /></label>
      <ErrorBox error={context.error ?? memory.error} />
      {context.isPending && <Loading />}
      {notice && <p role="status">{notice}</p>}
      {request && current && <Suspense fallback={<Loading />}>
        <GoalAction request={request} origin={{ dotId: dot.id, sessionId: dot.currentSessionId }}
          current={current} orders={group} close={() => setRequest(null)}
          done={message => { request.complete(); setRequest(null); setNotice(message); }} />
      </Suspense>}
      {v && <div className="goal-summary" key={v.sessionId}>
        {v.messages.map((msg) => <div key={msg.id} className="msg-text"><strong>{kinds[msg.kind]} · </strong>{msg.text}
          {msg.requestState && <p className="muted small">{statusText[msg.requestState]}</p>}
        </div>)}
        {ready && dot.brain.kind === "api" ? <Composer key={v.sessionId} initialText={drafts.get(v.sessionId) ?? seed}
          onDraftChange={(value, submitted) => {
            if (submitted !== undefined && drafts.get(v.sessionId) !== submitted) return;
            if (value) drafts.set(v.sessionId, value);
            else drafts.delete(v.sessionId);
          }} placeholder="仅发给本项负责人" pending={send.isPending}
          disabledReason={dot.status === "paused" ? "负责人已暂停" : null} error={send.error}
          hint="调用 API 大脑可能产生费用。发消息不会授权派发。" onSend={followUp} /> :
          <p>{ready ? "本版隔离会话仅支持 API 大脑。" : "当前任务暂不可发送消息。"}</p>}
        <Button viewOnly size="sm" disabled={context.isFetching} onClick={reload}>刷新会话</Button>
        {ready && dot.brain.kind === "api" && <a href={links.settings("config-changes", workOrderId)}>
          管理本单的配置代改授权与提议
        </a>}
        <h3>本次可用记忆</h3>
        <ErrorBox error={results.error} />
        {search && results.isFetching && <Loading />}
        {memories.map((entry) => <details key={entry.id} className="fold">
          <summary>{layers[entry.layer]} · {entry.title}</summary>
          <div className="fold-body">
            <p className="msg-text">{entry.body}</p>
            {entry.sourceId && <p>已确认的共享副本 · 来源 {entry.sourceId}</p>}
            {ready && <EditMemory key={"edit-" + entry.version} entry={entry} context={v} change={memory.mutateAsync} pending={memory.isPending} />}
            {ready && !entry.sourceId && <MemoryEditor key={"share-" + entry.version} source={entry} change={memory.mutateAsync} pending={memory.isPending} />}
            <Button size="sm" disabled={memory.isPending} onClick={() => setRemoveId(entry.id)}>删除这条记忆</Button>
          </div>
        </details>)}
        {ready && <MemoryEditor change={memory.mutateAsync} pending={memory.isPending} />}
        <ConfirmDialog open={!!remove} title="删除这条记忆？" confirmLabel="删除" pending={memory.isPending} error={memory.error}
          onCancel={() => setRemoveId(null)} onConfirm={() => { if (remove) memory.mutate({ kind: "delete", id: remove.id }); }}>
          <p>{remove?.title}</p><p>删除来源也会撤销共享副本，历史对话仍会保留。</p>
        </ConfirmDialog>
      </div>}
    </div>}
  </details>;
}
