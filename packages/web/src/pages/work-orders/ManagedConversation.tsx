// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { useGoalWorkOrders } from "../../api/queries.ts";
import { LazyGoalAction } from "../dots/LazyGoalAction.tsx";
import { goalFollowUp, scopedIntent, goalVersion } from "../dots/goalIntent.ts";
import type { GoalRequest } from "../dots/GoalAction.tsx";
import { useGoalStop } from "../dots/useGoalStop.ts";
import { useQuery } from "@tanstack/react-query";
import { configBatch, requestedConfigChange, type ConfigField, type ConfigView, patrolDraft, type ManagedMemoryAction, type Dot, type ManagedContextView, type ManagedOrder } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { Composer, PREVIEW_ONLY } from "../../components/Composer.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { EditMemory, MemoryEditor, ShareMemory, layers } from "../memory/ManagedMemory.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { ConfigChanges } from "../settings/ConfigChanges.tsx";

const statusText = {
  queued: "等待发送，重启后将重新核对权限",
  started: "本轮已开始，等待回执",
  unknown: "未取得回复，请核对用量后再试。不会自动重发",
  skipped: "没有开始记录，未排队",
};
const kinds = { user: "你", report: "执行报告", summary: "摘要", reply: "负责人", wake: "平台" };

export function ManagedConversation({ dot, workOrderId, m, ready, initialText, onSent, openConfig }: {
  dot: Dot; workOrderId: string; m: ManagedOrder; ready: boolean; initialText?: string; onSent?: () => void; openConfig?: boolean;
}) {
  const [open, setOpen] = useState(initialText !== undefined || !!openConfig);
  const [suggestion, suggest] = useState<{ field: ConfigField } | undefined>(() => {
    const field = requestedConfigChange(initialText ?? "")?.field ?? configBatch(initialText ?? "")?.[0]?.field;
    return field ? { field } : undefined;
  });
  const [review, expand] = useState(!!openConfig || !!suggestion);
  const [config, showConfig] = useState<ConfigView>();
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (openConfig) { setOpen(true); expand(true); }
  }, [openConfig]);
  const orders = useGoalWorkOrders(m.goalId, open);
  const group = (orders.error ? [] : orders.data?.items ?? []).filter(o => o.managed?.goalId === m.goalId && !o.managed.supersededBy);
  const current = group.find(o => o.id === workOrderId && o.managed!.revision === m.revision);
  const [request, setRequest] = useState<(GoalRequest & { complete: () => void }) | null>(null);
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [removeId, setRemoveId] = useState<{ id: string; version: number } | null>(null);
  const { api } = useServices();
  const readOnly = useReadOnly();
  const address = { workOrderId, revision: m.revision };
  const path = "/dots/" + encodeURIComponent(dot.id);
  const generation = dot.contextGeneration ?? 1;
  const stop = useGoalStop(JSON.stringify([dot.id, dot.currentSessionId, generation, workOrderId]));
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
      const v = await api.get<ManagedContextView>(path + "/managed-context", { ...address, sessionId: session, q: search });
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
    const follow = goalFollowUp(text);
    const intent = scopedIntent(follow.intent, text);
    if (follow.stop && current && !orders.error) {
      setRequest(null);
      setNotice("正在提交停止指令，尚未取得平台回执。");
      try {
        const result = await stop.pause(current, group, follow.stop.whole);
        if (intent.action === "pause") {
          complete();
          onSent?.();
          setNotice(result.message);
        } else {
          setNotice("");
          setRequest({ text, intent, version: goalVersion(group), pausedRevision: result.revision, complete });
        }
      } catch {
        setNotice("停止指令尚未确认。未发送模型消息或提交修订；请在原任务重试以核对原回执。");
      }
      return PREVIEW_ONLY;
    }
    if (intent.action === "clarify" && intent.message) {
      setNotice(intent.message);
      return PREVIEW_ONLY;
    }
    if (intent.action === "config") {
      // 只预选原文明确指定的字段。发送本身不能创建授权，服务端仍在投递时重新核对。
      const one = requestedConfigChange(text);
      const edits = configBatch(text) ?? (one ? [one] : []);
      const missing = edits.find(({ field }) => !config?.compatible || !config.grants.some(g =>
        g.workOrderId === workOrderId && g.dotId === dot.id && g.revision === m.revision && g.field === field && g.expires > Date.now()));
      expand(true);
      if (missing) {
        suggest({ field: missing.field });
        setNotice("尚未发送，已保留草稿。请在下方核对字段，限时授权后再发送。");
        return PREVIEW_ONLY;
      }
    }
    if (intent.action === "chat" || intent.action === "config") {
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
  const v = context.error ? undefined : context.data;
  const latest = v?.messages.at(-1);
  useEffect(() => {
    if (openConfig && v?.sessionId) panel.current?.scrollIntoView({ block: "nearest" });
  }, [openConfig, v?.sessionId]);
  if (readOnly) return <p>解锁后才能查看本次会话。</p>;
  const memories = search ? results.error ? [] : (results.data ?? []) : v?.memories ?? [];
  const remove = memories.find((entry) => entry.id === removeId?.id && entry.version === removeId.version);
  return <details className="fold" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>本版隔离会话与记忆</summary>
    {open && <div className="fold-body goal-summary">
      <p>仅展示当前授权范围内最近 100 条已送达消息和 100 条记忆。修订或变更授权后会切换会话。</p>
      <label>搜索本范围记忆 <input type="search" maxLength={256} value={search} onChange={e => setSearch(e.target.value)} /></label>
      <ErrorBox error={context.error ?? stop.error ?? memory.error} />
      {context.isPending && <Loading />}
      {notice && <p role="status">{notice}</p>}
      {current && (!current.managed!.paused || stop.isError) && <Button disabled={stop.isPending} onClick={() => {
        setNotice("正在提交停止指令，尚未取得平台回执。");
        void stop.pause(current, group).then(result => setNotice(result.message), () =>
          setNotice("停止指令尚未确认，请在原任务重试并核对原回执。"));
      }}>{stop.isError ? "核对原停止回执" : "暂停本项任务"}</Button>}
      {request && current && <LazyGoalAction request={request} origin={{ dotId: dot.id, sessionId: dot.currentSessionId }}
        current={current} orders={group} close={() => setRequest(null)}
        done={message => { request.complete(); setRequest(null); setNotice(message); }} />}
      {v && <div className="goal-summary" key={v.sessionId}>
        {v.messages.map((msg) => <div key={msg.id} className="msg-text"><strong>{kinds[msg.kind]} · </strong>{msg.text}
          {msg.requestState && <p className="muted small">{statusText[msg.requestState]}</p>}
        </div>)}
        {ready && dot.brain.kind === "api" ? <Composer key={v.sessionId} initialText={drafts.get(v.sessionId) ?? seed}
          suggestDraft={text => {
            const value = patrolDraft(text, dot.name);
            if (value) return { value, label: "仅替换草稿 · " + dot.name + "（" + dot.id + "） · " + value + "，需另行发送和授权" };
          }}
          onDraftChange={(value, submitted) => {
            if (submitted !== undefined && drafts.get(v.sessionId) !== submitted) return;
            if (value) drafts.set(v.sessionId, value);
            else drafts.delete(v.sessionId);
          }} placeholder="仅发给本项负责人" pending={send.isPending || stop.isPending}
          disabledReason={dot.status === "paused" ? "负责人已暂停" : null} error={send.error}
          hint="明确停止或收紧要求会先经平台暂停；其他消息调用 API 大脑可能产生费用，不会授权派发。" onSend={followUp} /> :
          <p>{ready ? "任务内的持续对话需要 API 大脑。普通提问可在 Dot 页直接发送。" : "当前任务暂不可发送消息。"}</p>}
        <Button viewOnly size="sm" disabled={context.isFetching} onClick={reload}>刷新会话</Button>
        {dot.brain.kind === "api" && <details className="fold" ref={panel} open={review} onToggle={e => expand(e.currentTarget.open)}>
          <summary>授权与回执</summary>
          {review && <div className="fold-body set-stack">
            <ConfigChanges initialOrder={workOrderId} scope={{ dotId: dot.id, revision: m.revision }} suggestion={suggestion}
              refreshKey={latest && latest.id + ":" + latest.requestState} onView={showConfig} />
          </div>}
        </details>}
        <h3>本次可用记忆</h3>
        <ErrorBox error={results.error} />
        {search && results.isFetching && <Loading />}
        {memories.map((entry) => <details key={entry.id} className="fold">
          <summary>{layers[entry.layer]} · {entry.title}</summary>
          <div className="fold-body">
            <p className="msg-text">{entry.body}</p>
            {entry.sourceId && <p>已确认的共享副本 · {entry.shareTarget === "resource" ? "仅限本项目或设备" : "此 Dot 的全部已授权项目与任务"} · 来源 {entry.sourceId}。如需更改，请先撤销共享再从来源重新预览。</p>}
            {ready && entry.editable && !entry.sourceId && <EditMemory key={"edit-" + entry.version} entry={entry} context={v} change={memory.mutateAsync} pending={memory.isPending} />}
            {ready && entry.editable && !entry.sourceId && <ShareMemory context={v} dotName={dot.name} key={"share-" + entry.version}
              resource={m.scope.kind === "project" ? "项目 " + m.scope.projectId : m.scope.kind === "host" ? "设备 " + (m.scope.machineId ?? "本机") : null}
              source={entry} change={memory.mutateAsync} pending={memory.isPending} />}
            <Button size="sm" disabled={memory.isPending} onClick={() => setRemoveId({ id: entry.id, version: entry.version })}>{entry.sourceId ? "撤销共享并删除副本" : "删除这条记忆"}</Button>
          </div>
        </details>)}
        {ready && <MemoryEditor hasResource={m.scope.kind !== "materials"} change={memory.mutateAsync} pending={memory.isPending} />}
        <ConfirmDialog open={!!remove} title="删除这条记忆？" confirmLabel="删除" pending={memory.isPending} error={memory.error}
          onCancel={() => setRemoveId(null)} onConfirm={() => { if (remove) memory.mutate({ kind: "delete", id: remove.id, version: remove.version }); }}>
          <p>{remove?.title}</p><p>删除来源也会撤销共享副本，历史对话仍会保留。</p>
        </ConfirmDialog>
      </div>}
    </div>}
  </details>;
}
