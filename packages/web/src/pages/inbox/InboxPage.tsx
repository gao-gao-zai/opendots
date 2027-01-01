// SPDX-License-Identifier: GPL-3.0-or-later
// Old inbox URLs remain valid; decisions and managed work use the same activity projection.
import { WORK_ORDER_TERMINAL, type NotificationKind, type RequestKind, type WorkOrder } from "@opendots/contracts";
import { useMutation } from "@tanstack/react-query";
import { links } from "../../lib/router.ts";
import { useDots, useRequests, useWorkOrderSummary, useNotifications } from "../../api/queries.ts";
import { commands } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { qk } from "../../api/keys.ts";
import { workOrderSummaryKey } from "../../api/workOrderSummary.ts";
import { useActivityDisconnected } from "../../api/activity.ts";
import { ReadOnlyContext, useReadOnly } from "../../lib/readOnly.ts";
import { Button } from "../../components/Button.tsx";
import { ListLayout, Section } from "../../components/Layout.tsx";
import { NotificationCard } from "../../components/NotificationCard.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { ActivityView } from "../activity/ActivityView.tsx";

import { useState } from "react";
import { RequestCard } from "../../components/RequestCard.tsx";
import { requestKind } from "../../i18n/zh.ts";
import { matchesRequestNumber, requestLookupCode, REQUEST_KIND_ORDER, sortRequests } from "../../lib/requests.ts";

/** 筛选下拉框按排序的先后列出种类。 */
const KINDS = (Object.keys(REQUEST_KIND_ORDER) as RequestKind[]).sort((a, b) => REQUEST_KIND_ORDER[a] - REQUEST_KIND_ORDER[b]);

function RequestsSection() {
  const requests = useRequests("pending", true);
  const [kind, setKind] = useState<RequestKind | "">("");
  const [number, setNumber] = useState("");
  const items = sortRequests((requests.data?.items ?? []).filter((r) =>
    (!kind || r.kind === kind) && matchesRequestNumber(r, number)));
  return (
    <Section
      className="inbox-sec"
      title="等你处理"
      count={requests.data?.items.length ?? 0}
      actions={
        <select className="filter" value={kind} onChange={(e) => setKind(e.target.value as RequestKind | "")} aria-label="按种类筛选">
          <option value="">全部种类</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {requestKind[k]}
            </option>
          ))}
        </select>
      }
    >
      <label>按待办编号定位
        <input aria-label="按待办编号定位" type="search" maxLength={256} value={number}
          placeholder="完整待办短号或请求编号"
          onChange={e => { setNumber(e.target.value); setKind(""); }} />
      </label>
      {number.trim() && <p className="muted">仅精确匹配当前可见待办。核对负责人和原始动作后再决定；编号本身不授予审批权限。</p>}
      {requests.isPending ? (
        <Loading />
      ) : requests.error ? (
        <ErrorBox error={requests.error} />
      ) : items.length === 0 ? (
        <Empty>{number.trim() ? "当前可见待办中没有匹配编号；请求可能已处理、过期或不在当前范围，请回原任务核对状态。" : "没有待处理的请求"}</Empty>
      ) : (
        <div className="stack">
          {items.map((r) => (
            <div key={r.id}>
              <p className="muted">待办编号 · {requestLookupCode(r.id)} · 请求编号 · {r.id}</p>
              <fieldset disabled={requests.isFetching} aria-busy={requests.isFetching} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                <RequestCard request={r} />
              </fieldset>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

const blocked = new Set<NotificationKind>([
  "dot_auto_paused", "dot_error", "context_full", "stop_timed_out", "merge_needs_clean_worktree", "init_failed",
  "agent_limited_no_reset", "codex_login_required", "checkpoint_failed", "work_order_stalled", "work_order_overdue",
  "work_order_unaccepted", "dot_wake_limited", "compaction_failed", "budget_reached", "work_order_budget_reached",
  "schedule_missed", "workspace_repair_failed", "runtime_reinstall_needed", "cost_untracked",
]);

export function noticeGroup(kind: NotificationKind) {
  if (blocked.has(kind)) return "需要排查";
  return kind === "work_order_closed" ? "任务结果" : "其他通知";
}

function NotificationsSection() {
  const notifications = useNotifications("unread");
  const disconnected = useActivityDisconnected();
  const readOnly = useReadOnly();
  const items = [...(notifications.data?.items ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const { api, live, queryClient } = useServices();
  // 一条条标为已读，每条都是独立的命令。
  const readAll = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) {
        if (!live.isLive() || readOnly) throw new Error("连接未核实或当前只读，不能修改通知。");
        const spec = commands.notificationRead(id);
        await api.command(spec.method, spec.path, spec.body);
      }
    },
    onSettled: () => {
      if (!live.isLive()) void queryClient.invalidateQueries({ queryKey: qk.notifications({ status: "unread" }) });
    },
  });
  return (
    <Section
      className="inbox-sec"
      title={
        <>
          通知
          {items.length > 0 && <span className="n inbox-unread-n">{items.length} 条未读</span>}
        </>
      }
      actions={
        items.length > 1 && (
          <Button variant="ghost" size="sm" icon="check" className="inbox-readall" disabled={readAll.isPending || disconnected} onClick={() => readAll.mutate(items.map((n) => n.id))}>
            全部标为已读
          </Button>
        )
      }
    >
      <ErrorBox error={readAll.error} />
      {notifications.isPending ? (
        <Loading />
      ) : notifications.error ? (
        <ErrorBox error={notifications.error} />
      ) : items.length === 0 ? (
        <Empty>没有未读通知</Empty>
      ) : (
        <div className="inbox-notes">
          {["需要排查", "任务结果", "其他通知"].map(title => {
            const group = items.filter(n => noticeGroup(n.kind) === title);
            return group.length > 0 && <section key={title} aria-label={title}>
              <h3>{title} · {group.length}</h3>
              <ReadOnlyContext.Provider value={readOnly || disconnected}>{group.map(n => <NotificationCard key={n.id} notification={n} />)}</ReadOnlyContext.Provider>
            </section>;
          })}
        </div>
      )}
    </Section>
  );
}

export function managedGroup(order: WorkOrder) {
  const m = order.managed;
  if (!m || m.supersededBy) return null;
  if (m.recovery && !m.recovery.confirmedAt) return "执行结果待核实";
  if (order.status !== "canceled" && (m.blockedBy || m.changedHead ||
      (!WORK_ORDER_TERMINAL.includes(order.status) && order.plan.some(step => step.managed && step.status === "blocked")) ||
      m.criteria.some(c => c.status === "failed" || c.evidenceClearedAt || c.evidenceExpiredAt)))
    return "受阻任务";
  if (WORK_ORDER_TERMINAL.includes(order.status)) return "最近交付结果";
  if (!m.accepted && !m.paused && !m.agentId && order.status === "working") return "待接单";
  return null;
}

// Events may be replayed after a reconnect. Only the most recent projection
// can put an item back in the owner's inbox.
export function managedRows(items: readonly WorkOrder[], owner = "", goal = "") {
  const latest = new Map<string, WorkOrder>();
  for (const w of items) {
    if (!w.managed) continue;
    const prev = latest.get(w.id);
    if (prev?.managed && (prev.managed.revision > w.managed.revision ||
        (prev.managed.revision === w.managed.revision && prev.updatedAt > w.updatedAt))) continue;
    latest.set(w.id, w);
  }
  return [...latest.values()].filter(w => managedGroup(w) && (!owner || w.dotId === owner) &&
    (!goal || w.managed!.goalId === goal)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}


function ManagedInbox() {
  const locked = useReadOnly();
  const dots = useDots();
  const [owner, setOwner] = useState("");
  const [goal, setGoal] = useState("");
  const [search, setSearch] = useState("");
  const [cursor, setCursor] = useState<string>();
  const orders = useWorkOrderSummary({ purpose: "inbox", dotId: owner || undefined, goalId: goal || undefined, q: search, cursor, limit: 40 }, !locked);
  if (locked) return null;
  const all = orders.error ? [] : orders.data?.items ?? [];
  const owners = dots.data?.items ?? [];
  const goals = new Map(all.map(w => [w.managed.goalId, w.managed.goalTitle]));
  return <>
    <div className="toolbar aw-toolbar">
      <select aria-label="按任务负责人筛选" value={owner} onChange={e => { setOwner(e.target.value); setGoal(""); setCursor(undefined); }}>
        <option value="">全部负责人</option>
        {owners.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        {owner && !owners.some(d => d.id === owner) && <option value={owner}>{owner}</option>}
      </select>
      <select aria-label="按目标筛选" value={goal} onChange={e => { setGoal(e.target.value); setCursor(undefined); }}>
        <option value="">全部目标</option>
        {[...goals].map(([id, title]) => <option key={id} value={id}>{title} · {id.slice(-8)}</option>)}
        {goal && !goals.has(goal) && <option value={goal}>{goal}</option>}
      </select>
      <input aria-label="搜索待办任务" type="search" maxLength={256} value={search} onChange={e => { setSearch(e.target.value); setCursor(undefined); }} />
      <span role="status">当前 {orders.data?.total ?? 0} 项 · 本页 {all.length} 项</span>
      <Button viewOnly size="sm" onClick={() => { setCursor(undefined); void orders.refetch(); }}>第一页</Button>
      {orders.data?.nextCursor && <Button viewOnly size="sm" onClick={() => setCursor(orders.data!.nextCursor!)}>下一页待办</Button>}
    </div>
    <p className="muted">按建单时间排列；新任务或新匹配项请回第一页查看。</p>
    {orders.isPending && <Loading />}
    {orders.error && <ErrorBox error={orders.error} />}
    {(["执行结果待核实", "待接单", "受阻任务", "最近交付结果"] as const).map(title => {
      const group = all.filter(w => w.inboxGroup === title);
      return group.length > 0 && <Section key={title} title={title} count={group.length}
        actions={<a className="link" href={links.workOrders()}>查看任务单</a>}>
        <div className="stack">{group.map(w => <a key={w.id} className="link" href={links.workOrder(w.id)}>
          {w.title} · 第 {w.managed.revision} 版 · {title === "受阻任务" ? "需要核对" : title === "执行结果待核实" ? "核对原轮次" : title === "待接单" ? "查看接单条件" : w.status === "completed" ? "已验收" : w.status === "canceled" ? "已取消" : w.status === "rejected" ? "已拒绝" : "失败"}
        </a>)}</div>
      </Section>;
    })}
  </>;
}

export function InboxPage() {
  const { queryClient } = useServices();
  // Keep an already loaded inbox usable on handoff, including on older servers.
  const [original, setOriginal] = useState(() =>
    queryClient.getQueryData(workOrderSummaryKey({ purpose: "inbox", q: "", limit: 40 })) !== undefined);
  const disabled = useActivityDisconnected();
  const readOnly = useReadOnly();
  return <ListLayout title="收件箱">
    {!original && <Section title="等你处理" actions={<a className="link" href={links.activity()}>在活动中查看同一结果</a>}>
      <ActivityView all />
    </Section>}
    <Button viewOnly size="sm" aria-expanded={original} onClick={() => setOriginal(!original)}>
      {original ? "收起原收件箱" : "按待办编号或种类查找 · 打开原收件箱"}
    </Button>
    {original && <ReadOnlyContext.Provider value={readOnly || disabled}>
      <RequestsSection />
      <ManagedInbox />
    </ReadOnlyContext.Provider>}
    <NotificationsSection />
  </ListLayout>;
}
