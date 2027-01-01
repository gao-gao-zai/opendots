// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ActivityBucket, ActivityItem, ActivityPage, Request } from "@opendots/contracts";
import { ApiRequestError } from "../../api/client.ts";
import { useActivity, useActivityDisconnected, resolveActivity } from "../../api/activity.ts";
import { activityBuckets, activityBucketLabels, activityContinuation, activityResolveKey, activityRows, activityRowKey, activityScope,
  type ActivityScope } from "../../api/activityState.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { FilterTabs, SearchBox } from "../../components/Controls.tsx";
import { RequestCard } from "../../components/RequestCard.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { ReadOnlyContext, useReadOnly } from "../../lib/readOnly.ts";
import { links, navigate } from "../../lib/router.ts";
import { WorkOrderPanel } from "../work-orders/WorkOrderPanel.tsx";
import { LazyWatchManager } from "./LazyWatchManager.tsx";
import { WatchNotice } from "./WatchNotice.tsx";
import "./activity.css";

const matchLabels = { title: "标题匹配", decision: "决定匹配", dialogue: "本人问答匹配", id: "编号匹配" };

export function ActivityRows({ items, disconnected, onOpen }: {
  items: readonly ActivityItem[]; disconnected: boolean; onOpen: (item: ActivityItem) => void;
}) {
  return <ul className="activity-rows" aria-label="活动结果">
    {activityRows(items).map(item => <li key={activityRowKey(item)} className="activity-row">
      <span className="activity-title">{item.title}</span>
      <p className="muted activity-meta">{activityBucketLabels[item.bucket]} · {item.dotId ?? "本人待办"}
        {item.revision !== undefined && <> · 第 {item.revision} 版</>} · 更新于 {item.updatedAt}</p>
      <p className="activity-next">{item.next}</p>
      {item.match && <p className="muted activity-meta">{matchLabels[item.match]}</p>}
      {item.snippet && <p className="activity-snippet">{item.snippet}</p>}
      <Button viewOnly size="sm" className="activity-open" disabled={disconnected}
        data-activity-row={activityRowKey(item)} onClick={() => onOpen(item)}>
        {disconnected ? "连接恢复后重新核实" : "重新核实并查看"}
      </Button>
    </li>)}
  </ul>;
}

/** Render only a newly loaded, still-pending request through the original approval UI. */
function OriginalRequest({ requestId, disabled }: { requestId: string; disabled: boolean }) {
  const { api } = useServices();
  const disconnected = useActivityDisconnected();
  const query = useQuery({ queryKey: ["activity", "request", requestId],
    queryFn: async () => {
      const page = await api.get<{ items: Request[] }>("/requests", { status: "pending" });
      return page.items.find(request => request.id === requestId) ?? null;
    }, enabled: !disconnected, retry: false, staleTime: 0, refetchOnMount: "always" });
  if (query.isPending) return <Loading />;
  if (query.error) return <ErrorBox error={query.error} />;
  // Preserve the user's unsent answer during a background recheck of the same request.
  return query.data ? <fieldset disabled={disabled || query.isFetching} aria-busy={query.isFetching}
    style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
    <RequestCard key={requestId} request={query.data} />
  </fieldset> : <p role="status">这项决定已处理、失效或不在当前可见范围，请重新核对最新状态。</p>;
}

export function ActivityDetail({ identity, scope, onBack, onContinue }: {
  identity: Pick<ActivityItem, "kind" | "id">; scope: ActivityScope; onBack: () => void; onContinue?: (item: ActivityItem) => void;
}) {
  const { api, live, queryClient } = useServices();
  const disconnected = useActivityDisconnected();
  const readOnly = useReadOnly();
  const [orderOpen, setOrderOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const query = useQuery({ queryKey: activityResolveKey(scope, identity),
    queryFn: () => resolveActivity(api, scope, identity), enabled: !disconnected,
    retry: false, staleTime: 0, refetchOnMount: "always", ...(identity.kind === "dialogue" && { gcTime: 0, refetchInterval: 60_000 }) });
  const item = query.error ? undefined : query.data?.item;
  const disabled = disconnected || query.isFetching || busy;

  const open = async (action: "order" | "continue" | "source" | "schedule") => {
    if (!live.isLive() || disabled) return;
    setBusy(true); setActionError(null);
    try {
      const latest = await resolveActivity(api, scope, identity);
      if (!mounted.current || !live.isLive()) return;
      queryClient.setQueryData(activityResolveKey(scope, identity), latest);
      const current = latest.item;
      if (action === "order" && current.orderId) setOrderOpen(true);
      else if (action === "continue") {
        const target = activityContinuation(current);
        if (!target) throw new Error("这个活动已无法接续，请重新核对原任务。");
        if (onContinue) onContinue(current); else navigate(links.activityReply(target));
      } else if (action === "source" && current.sourceDotId && current.sourceSessionId) {
        navigate(links.dot(current.sourceDotId, current.sourceSessionId));
      } else if (action === "schedule" && current.kind === "schedule") navigate(links.schedule(current.id));
      else throw new Error("入口已变化或来源已清除，请重新核对。");
    } catch (error) { if (mounted.current) { setOrderOpen(false); setActionError(error); } }
    finally { if (mounted.current) setBusy(false); }
  };

  return <div className="activity" aria-label="核实活动详情">
    <div className="activity-actions">
      <Button viewOnly size="sm" onClick={onBack}>返回活动列表</Button>
      <Button viewOnly size="sm" disabled={disabled} onClick={() => {
        setActionError(null);
        void queryClient.invalidateQueries({ queryKey: ["activity", "request"] });
        void query.refetch();
      }}>重新核实当前状态</Button>
    </div>
    {(disconnected || query.isFetching) && <p className="notice" role="status">{disconnected
      ? "连接已中断，当前记录只读。恢复连接后重新核实，再处理或接续。" : "正在重新核实权限与最新版本…"}</p>}
    {query.isPending && !query.error && !disconnected && <Loading />}
    {query.error && <><ErrorBox error={query.error} /><p>这项活动可能已失效、已处理或不在可见范围；列表标题不能作为操作依据。</p>
      <Button viewOnly disabled={disconnected || query.isFetching} onClick={() => void query.refetch()}>重新核实</Button></>}
    <ErrorBox error={actionError} />
    {item && !(item.kind === "dialogue" && (disconnected || query.isFetching)) && <>
      <h3>{item.title}</h3>
      <p>{item.next}</p>
      {item.snippet && <p className="activity-snippet">{item.snippet}</p>}
      <p className="muted">{activityBucketLabels[item.bucket]}{item.revision !== undefined && <> · 第 {item.revision} 版</>} · 更新于 {item.updatedAt}</p>
      <ReadOnlyContext.Provider value={readOnly || disabled}>
        {item.requestId && (item.status === "pending"
          ? <OriginalRequest requestId={item.requestId} disabled={disabled} />
          : <p role="status">这项决定已处理、失效或撤销，不能再次批准。</p>)}
        <div className="activity-actions">
          {item.orderId && <Button viewOnly size="sm" disabled={disabled} onClick={() => void open("order")}>查看任务单与办理</Button>}
          {activityContinuation(item) && <Button viewOnly size="sm" disabled={disabled} onClick={() => void open("continue")}>继续聊</Button>}
          {item.sourceDotId && item.sourceSessionId && <Button viewOnly size="sm" disabled={disabled} onClick={() => void open("source")}>回原对话</Button>}
          {item.kind === "schedule" && <Button viewOnly size="sm" disabled={disabled} onClick={() => void open("schedule")}>查看原定时任务</Button>}
        </div>
        {orderOpen && item.orderId && !actionError && <div className="activity-order-detail"><WorkOrderPanel key={item.orderId} workOrderId={item.orderId} /></div>}
      </ReadOnlyContext.Provider>
    </>}
  </div>;
}

export function ActivityView({ dotId, all = !dotId, initialBucket = "attention", allowAll = true, onContinue }: {
  dotId?: string; all?: boolean; initialBucket?: ActivityBucket; allowAll?: boolean; onContinue?: (item: ActivityItem) => void;
}) {
  const disconnected = useActivityDisconnected();
  const [expanded, setExpanded] = useState(all);
  const scope = activityScope({ dotId, all: expanded });
  const [filter, setFilter] = useState<{ term: string; value: ActivityBucket | "all" }>({ term: "", value: initialBucket });
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const composing = useRef(false);
  useEffect(() => { if (composing.current) return; const timer = setTimeout(() => setQ(search.trim().slice(0, 180)), 250); return () => clearTimeout(timer); }, [search]);
  const bucket = filter.term === q ? filter.value : q ? "all" : initialBucket;
  const pageFor = JSON.stringify([scope, bucket, q]);
  const [paging, setPaging] = useState<{ for: string; cursors: (string | undefined)[] }>({ for: pageFor, cursors: [undefined] });
  const cursors = paging.for === pageFor ? paging.cursors : [undefined];
  const cursor = cursors.at(-1);
  const query = useActivity({ ...scope, ...(bucket !== "all" && { bucket }), q, limit: 40, ...(cursor && { cursor }) });
  const [selected, setSelected] = useState<Pick<ActivityItem, "kind" | "id" | "dotId"> | null>(null);
  const returnFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!selected && returnFocus.current) {
      document.querySelector<HTMLButtonElement>(`[data-activity-row="${CSS.escape(returnFocus.current)}"]`)?.focus();
      returnFocus.current = null;
    }
  }, [selected]);
  const page = (q && (disconnected || query.isFetching)) || query.error && !(query.error instanceof ApiRequestError && query.error.status === 0) ? undefined : query.data;
  if (selected) return <ActivityDetail key={JSON.stringify([scope, selected])} identity={selected} scope={selected.kind === "dialogue" && selected.dotId ? { dotId: selected.dotId } : scope} onBack={() => setSelected(null)} onContinue={onContinue} />;
  return <div className="activity" aria-label="活动中心">
    {bucket !== "watching" && <WatchNotice dotId={scope.all ? undefined : scope.dotId} onOpen={() => setFilter({ term: q, value: "watching" })} />}
    <FilterTabs<ActivityBucket | "all"> label="按活动状态筛选" value={bucket} onChange={value => setFilter({ term: q, value })}
      tabs={[...(q ? [{ value: "all" as const, label: "全部", count: page && Object.values(page.counts).reduce((x, y) => x + y, 0) }] : []),
        ...activityBuckets.map(value => ({ value, label: activityBucketLabels[value], count: page?.counts[value] }))]} />
    <div className="activity-toolbar">
      <div onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; setQ(search.trim().slice(0, 180)); }}>
        <SearchBox value={search} onChange={setSearch} placeholder="搜索标题、决定、本人问答或编号" label="检索当前可见活动" />
      </div>
      {dotId && allowAll && <label><input type="checkbox" checked={expanded} onChange={event => setExpanded(event.target.checked)} />查看全部本人活动</label>}
      <Button viewOnly size="sm" disabled={disconnected || query.isFetching} onClick={() => {
        setPaging({ for: pageFor, cursors: [undefined] }); if (!cursor) void query.refetch();
      }}>重新核对第一页</Button>
    </div>
    <p className="muted activity-summary">{scope.all ? "全部本人可见范围" : "当前 Dot、本人指派及协调范围"} · 计数包含当前检索的全部页</p>
    {bucket === "watching" && <LazyWatchManager key={JSON.stringify(scope)} dotId={scope.all ? undefined : scope.dotId} />}
    {q && <p className="muted">问答仅检索本浏览器各 Dot 当前会话近 24 小时内最近 60 条记录。{search.trim().length > 180 && "仅使用前 180 个字符。"}</p>}
    {disconnected && <p className="notice" role="status">连接已中断，仅显示上次读取的活动。办理与继续聊将在恢复连接后重新核实。</p>}
    {query.error && <ErrorBox error={query.error} />}
    {query.isPending && !disconnected ? <Loading /> : page?.items.length ? <ActivityRows items={page.items} disconnected={disconnected}
      onOpen={item => { returnFocus.current = activityRowKey(item); setSelected({ kind: item.kind, id: item.id, dotId: item.dotId }); }} />
      : !query.error && <Empty>{disconnected ? "当前范围没有已读取的活动快照。" : q || bucket === "all" ? "当前可见范围内没有匹配活动。" : bucket === "watching"
        ? "没有持续关注活动；定时任务仍可从原入口查看。" : `没有${activityBucketLabels[bucket]}的活动。`}</Empty>}
    {page && <>
      <p className="muted activity-summary" role="status">核对时间 {page.checkedAt} · 事件 #{page.sequence} · 本页 {page.items.length} 项</p>
      <div className="activity-pagination">
        <span>第 {cursors.length} 页</span>
        <Button viewOnly size="sm" disabled={cursors.length <= 1 || query.isFetching} onClick={() => setPaging({ for: pageFor, cursors: cursors.slice(0, -1) })}>上一页</Button>
        <Button viewOnly size="sm" disabled={disconnected || !page.nextCursor || query.isFetching} onClick={() => {
          if (page.nextCursor) setPaging({ for: pageFor, cursors: [...cursors, page.nextCursor] });
        }}>下一页</Button>
      </div>
    </>}
    {query.error instanceof ApiRequestError && query.error.status === 409 && <Button viewOnly disabled={disconnected} onClick={() => {
      setPaging({ for: pageFor, cursors: [undefined] }); if (!cursor) void query.refetch();
    }}>分页已变化，回第一页核对</Button>}
  </div>;
}

export function ActivityCount({ dotId, compact = false }: { dotId?: string; compact?: boolean }) {
  const query = useActivity({ ...activityScope({ dotId }), bucket: "attention", q: "", limit: 1 });
  const counts: ActivityPage["counts"] | undefined = query.error ? undefined : query.data?.counts;
  const title = counts ? `${counts.attention} 项需要你 · ${counts.running} 项进行中` : "活动计数待核实";
  return <span className="activity-count" title={title} aria-label={title}>{counts
    ? compact ? `${counts.attention} 待办` : title : "活动 · 待核实"}</span>;
}
