// SPDX-License-Identifier: GPL-3.0-or-later
// 系统通知（m5-spec 第 8 节）：事件 → 要弹的东西、开关和焦点、去重、只由负责的标签页弹、回放不弹、只弹新出现的。
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, NOTIFY_LINKS, NOTIFY_TEXT, notifyCandidateOf, notifyShownOf } from "@opendots/contracts";
import type { AgentTurn, Delivery, StoredEvent } from "@opendots/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ServicesContext, type Services } from "../api/services.ts";
import { applyCacheOps, planCacheOps } from "../api/cacheUpdates.ts";
import { workOrderSummaryKey } from "../api/workOrderSummary.ts";
import { InboxPage, managedRows } from "../pages/inbox/InboxPage.tsx";
import { workOrder } from "../test/m2-f-fixtures.ts";
import { qk } from "../api/keys.ts";
import type { ApiClient } from "../api/client.ts";
import { knownInCache, notifySettingsSource, otherTabFocused, FOCUS_KEY, FOCUS_STALE_MS, pushToast, createToastStore, dropToast, TOAST_MAX } from "./browserNotifier.ts";
import {
  BODY_MAX,
  INFORMATIONAL_KINDS,
  NOTIFICATION_CATEGORY,
  NOTIFY_CATEGORIES,
  Notifier,
  SEEN_KEY,
  SEEN_MAX,
  candidateOf,
  decide,
  markSeen,
  oneLine,
  shownOf,
  vaultLockedCandidate,
} from "./notifier.ts";
import type { KeyValueStorage, NotifierDeps, NotifyShown, NotifySettings } from "./notifier.ts";
import { notification, request, stored } from "../test/fixtures.ts";
import { notificationKind, notifyText, requestKind, turnStatus } from "../i18n/zh.ts";
import { links } from "./router.ts";

const N: NotifySettings = DEFAULT_SETTINGS.notify;

function memStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

const reqEvent = (over: Parameters<typeof request>[0] = {}): StoredEvent => stored({ type: "request.updated", payload: request(over) });
const ntfEvent = (over: Parameters<typeof notification>[0] = {}): StoredEvent => stored({ type: "notification.updated", payload: notification(over) });
const turnEvent = (over: Partial<AgentTurn>): StoredEvent =>
  stored({ type: "agent_turn.updated", payload: { id: "turn_1", agentId: "ag_1", status: "completed", dotId: "dot_1", ...over } as AgentTurn });
const deliveryEvent = (over: Partial<Delivery>): StoredEvent =>
  stored({ type: "delivery.updated", payload: { id: "dlv_1", dotId: "dot_1", kind: "scheduled_task", status: "pending", text: "每天九点看一眼 CI", ...over } as Delivery });

describe("事件 → 要弹的东西（第 8.2 节的分类）", () => {
  it("待处理的请求归'待你处理'，dot_question 归'Dot 提问'；不是 pending 的不弹", () => {
    const a = candidateOf(reqEvent({ id: "req_a", kind: "agent_approval", title: "要执行命令" }));
    expect(a).toMatchObject({ tag: "req_a", source: "request", category: "pendingRequests", kind: "Agent 审批", dotId: "dot_1", line: "要执行命令", href: "#/inbox" });
    expect(candidateOf(reqEvent({ kind: "dot_question" }))?.category).toBe("dotQuestion");
    expect(candidateOf(reqEvent({ kind: "schedule_request" }))?.category).toBe("pendingRequests");
    expect(candidateOf(reqEvent({ status: "answered" }))).toBeNull();
  });

  it("通知按种类归类：任务单结束、Dot 出状况、预算、密钥库；别的种类、已读的不弹", () => {
    expect(candidateOf(ntfEvent({ kind: "work_order_closed", workOrderId: "wo_1" }))).toMatchObject({ category: "workOrderFinished", href: "#/work-orders/wo_1" });
    for (const kind of ["dot_auto_paused", "dot_error", "context_full", "compaction_failed", "dot_builtin_tool"] as const) {
      expect(candidateOf(ntfEvent({ kind }))?.category).toBe("dotTrouble");
    }
    for (const kind of ["budget_warning", "budget_reached", "work_order_budget_reached", "schedule_missed", "cost_untracked", "price_unknown"] as const) {
      expect(candidateOf(ntfEvent({ kind }))?.category).toBe("budget");
    }
    expect(candidateOf(ntfEvent({ kind: "vault_unlock_failures", dotId: null }))).toMatchObject({ category: "vault", href: "#/inbox" });
    expect(candidateOf(ntfEvent({ kind: "dot_error", dotId: "dot_9" }))?.href).toBe("#/dots/dot_9");
    expect(candidateOf(ntfEvent({ kind: "restart_summary" }))).toBeNull();
    expect(candidateOf(ntfEvent({ kind: "dot_error", status: "read" }))).toBeNull();
  });

  it("定时任务叫醒 Dot 的投递归'定时任务触发'，Agent 结束的一轮归'Agent 一轮结束'", () => {
    expect(candidateOf(deliveryEvent({}))).toMatchObject({ category: "scheduleFired", kind: "定时任务到点", line: "每天九点看一眼 CI", href: "#/dots/dot_1" });
    expect(candidateOf(deliveryEvent({ kind: "user_message" }))).toBeNull();
    expect(candidateOf(deliveryEvent({ status: "dropped" }))).toBeNull();
    // 送到的那次更新不弹（到点时网页没开、Dot 暂停着，后来恢复送到的不算到点，审查 F-NT-5）
    expect(candidateOf(deliveryEvent({ status: "delivered" }))).toBeNull();
    expect(candidateOf(deliveryEvent({ status: "held" }))).toMatchObject({ category: "scheduleFired" });
    const t = candidateOf(turnEvent({ status: "failed" }), (id) => (id === "ag_1" ? "修登录页" : null));
    expect(t).toMatchObject({ category: "agentTurnEnded", kind: "Agent 一轮结束", line: "修登录页：失败", href: "#/agents/ag_1" });
    expect(candidateOf(turnEvent({ status: "running" }))).toBeNull();
  });

  it("每个分类都有归属（表里的通知种类都是有效分类），设置页按第 8.2 节的顺序列八个，后面是里程碑 7 的机器连接", () => {
    expect(NOTIFY_CATEGORIES).toEqual(["pendingRequests", "dotQuestion", "workOrderFinished", "dotTrouble", "budget", "vault", "scheduleFired", "agentTurnEnded", "machineLink"]);
    for (const c of Object.values(NOTIFICATION_CATEGORY)) expect(NOTIFY_CATEGORIES).toContain(c);
    // 默认开关照第 8.2 节：最后两类关着
    expect(NOTIFY_CATEGORIES.filter((c) => !N[c])).toEqual(["scheduleFired", "agentTurnEnded"]);
  });
});

describe("内容（第 8.3 节）", () => {
  it("正文一行纯文本，最多 120 字（按码点），多了截断加省略号", () => {
    expect(oneLine("  第一行\n第二行\t  第三行 ")).toBe("第一行 第二行 第三行");
    const long = "字".repeat(200);
    const out = oneLine(long);
    expect(Array.from(out)).toHaveLength(BODY_MAX);
    expect(out.endsWith("…")).toBe(true);
    // 表情符号算一个字，不会被截成半个
    expect(Array.from(oneLine("😀".repeat(130)))).toHaveLength(BODY_MAX);
  });

  it("标题是'种类 · Dot 名'，没有 Dot 的只写种类；只显示种类时没有正文", () => {
    const c = candidateOf(reqEvent({ kind: "dot_question", title: "要不要先合并？" }))!;
    const name = (id: string) => (id === "dot_1" ? "前端 Dot" : null);
    expect(shownOf(c, N, name)).toEqual({ tag: "req_1", title: "Dot 向你提问 · 前端 Dot", body: "要不要先合并？", href: "#/inbox" });
    expect(shownOf(c, { ...N, kindOnly: true }, name).body).toBe("");
    expect(shownOf({ ...c, dotId: null }, N, name).title).toBe("Dot 向你提问");
  });
});

describe("怎么弹：开关、焦点、权限", () => {
  const base = { focused: false, otherFocused: false, permission: "granted" as const };
  it("分类关着的不弹", () => {
    expect(decide("scheduleFired", N, base)).toBe("none");
    expect(decide("scheduleFired", { ...N, scheduleFired: true }, base)).toBe("system");
  });
  it("前台时不弹：有焦点的标签页给页内提示，别的标签页什么都不做；关掉这一项照常弹系统通知", () => {
    expect(decide("pendingRequests", N, { ...base, focused: true })).toBe("toast");
    expect(decide("pendingRequests", N, { ...base, otherFocused: true })).toBe("none");
    const off = { ...N, suppressWhenFocused: false };
    expect(decide("pendingRequests", off, { ...base, focused: true })).toBe("system");
    expect(decide("pendingRequests", off, { ...base, otherFocused: true })).toBe("system");
  });
  it("没权限：有焦点时退回页内提示，没焦点就不弹", () => {
    for (const permission of ["default", "denied", "unsupported"] as const) {
      expect(decide("pendingRequests", N, { ...base, permission })).toBe("none");
      expect(decide("pendingRequests", { ...N, suppressWhenFocused: false }, { ...base, permission, focused: true })).toBe("toast");
    }
  });
});

describe("去重：localStorage 里最近 500 个已弹编号", () => {
  it("同一个编号只算一次，存最近 500 个", () => {
    const s = memStorage();
    const mem: string[] = [];
    expect(markSeen(s, mem, "a")).toBe(true);
    expect(markSeen(s, mem, "a")).toBe(false);
    for (let i = 0; i < SEEN_MAX + 10; i++) markSeen(s, mem, `t${i}`);
    const kept = JSON.parse(s.data.get(SEEN_KEY)!) as string[];
    expect(kept).toHaveLength(SEEN_MAX);
    expect(kept.at(-1)).toBe(`t${SEEN_MAX + 9}`);
    // 最早的被挤掉了，再来会再弹一次
    expect(markSeen(s, mem, "a")).toBe(true);
  });
  it("别的标签页弹过的（同一个 localStorage）不再弹；存不下时只记在内存里", () => {
    const s = memStorage();
    expect(markSeen(s, [], "x")).toBe(true);
    expect(markSeen(s, [], "x")).toBe(false);
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {},
    };
    const mem: string[] = [];
    expect(markSeen(broken, mem, "y")).toBe(true);
    expect(markSeen(broken, mem, "y")).toBe(false);
    expect(markSeen(null, mem, "y")).toBe(false);
  });
});

interface Harness {
  notifier: Notifier;
  deps: NotifierDeps;
  shown: NotifyShown[];
  toasts: NotifyShown[];
  opened: string[];
  clicks: (() => void)[];
  state: { live: boolean; focused: boolean; otherFocused: boolean; leader: boolean; permission: NotificationPermission | "unsupported"; settings: NotifySettings; known: Set<string> };
}

function harness(storage: KeyValueStorage = memStorage()): Harness {
  const state: Harness["state"] = { live: true, focused: false, otherFocused: false, leader: true, permission: "granted", settings: N, known: new Set() };
  const h: Omit<Harness, "notifier" | "deps"> = { shown: [], toasts: [], opened: [], clicks: [], state };
  const deps: NotifierDeps = {
    isLive: () => state.live,
    settings: () => state.settings,
    dotName: (id) => (id === "dot_1" ? "前端 Dot" : null),
    agentName: () => null,
    known: (c) => state.known.has(c.tag),
    storage,
    focused: () => state.focused,
    otherFocused: () => state.otherFocused,
    permission: () => state.permission,
    isLeader: () => state.leader,
    showSystem: (n, onClick) => {
      h.shown.push(n);
      h.clicks.push(onClick);
    },
    toast: (n) => h.toasts.push(n),
    open: (href) => h.opened.push(href),
  };
  return { ...h, deps, notifier: new Notifier(deps) };
}

describe("通知器", () => {
  it("T25 重连和负责标签页交接时，筛选计数、详情、决定按钮与系统通知都只出现一次", () => {
    const shared = memStorage();
    const first = harness(shared);
    const second = harness(shared);
    second.state.leader = false;
    const newCache = () => new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } });
    const original = newCache(), qc = newCache();
    const services = { queryClient: qc, api: {}, live: { isLive: () => true } } as unknown as Services;
    const render = () => renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services },
      createElement(QueryClientProvider, { client: qc }, createElement(InboxPage))));
    for (const cache of [original, qc])
      for (const key of [qk.dots(), qk.requests({ status: "pending" }), qk.notifications({ status: "unread" }), qk.workOrders()])
        cache.setQueryData(key, { items: [], nextCursor: null });
    const item = workOrder({ title: "发布", managed: {
      goalId: "g", goalTitle: "交付", members: ["wo_1"], scope: { kind: "materials" }, revision: 1, paused: false,
      dependsOn: [], criteria: [{ id: "c", title: "核对", status: "pending" }], history: [],
    } });
    for (const cache of [original, qc]) cache.setQueryData(qk.workOrder(item.id), { id: item.id, agents: [] });
    const approval = request({ kind: "spawn_approval", agentId: null, title: "请确认派出", body: "只读核对",
      data: { preset: "read_only", network: false, workspaceId: "ws_1", title: "核对", workOrderId: item.id },
      options: [{ id: "approve", label: "批准" }, { id: "reject", label: "拒绝" }] });
    const events = [
      stored({ type: "work_order.updated", payload: item }),
      stored({ type: "work_order.updated", payload: { ...item, id: "another", dotId: "other",
        managed: { ...item.managed!, members: ["another"], goalId: "g2" } } }),
      stored({ type: "request.updated", payload: approval }),
    ];
    const deliver = (h: Harness, e: StoredEvent) => {
      h.notifier.handleEvent(e);
      applyCacheOps(h === first ? original : qc, planCacheOps(e));
    };
    for (const e of events) {
      deliver(second, e);
      deliver(first, e);
    }
    expect(first.shown.map(n => n.tag)).toEqual([approval.id]);
    first.state.live = false;
    first.state.leader = false;
    second.state.leader = true;
    for (const e of events) deliver(second, e);
    first.state.live = true;
    for (const e of events) deliver(first, e);
    expect(original.getQueryData(qk.workOrders())).toEqual(qc.getQueryData(qk.workOrders()));
    const rows = qc.getQueryData<{ items: typeof item[] }>(qk.workOrders())!.items;
    expect(rows).toHaveLength(2);
    expect(managedRows(rows, item.dotId, "g")).toEqual([item]);
    expect(managedRows(rows, item.dotId, "g2")).toEqual([]);
    expect(qc.getQueryData(qk.workOrder(item.id))).toMatchObject(item);
    // SSE invalidates the bounded inbox. Emulate its subsequent HTTP scalar response;
    // an event alone must never materialize full bodies in the summary cache.
    const summaryKey = workOrderSummaryKey({ purpose: "inbox", q: "", limit: 40 });
    const scalarRows = rows.map(w => ({ id: w.id, title: w.title, dotId: w.dotId, status: w.status,
      updatedAt: w.updatedAt, managed: { goalId: w.managed!.goalId, goalTitle: w.managed!.goalTitle,
        revision: w.managed!.revision }, inboxGroup: "待接单" }));
    qc.setQueryData(summaryKey, { items: scalarRows, total: scalarRows.length, nextCursor: null });
    const html = render();
    expect(html).toContain("当前 2 项");
    // The request also links to its parent. Count only rows in the managed inbox.
    expect(html.match(/href="#\/work-orders\/wo_1">发布 · 第 1 版 · 查看接单条件/g)).toHaveLength(1);
    expect(html.match(/>批准派出<\/button>/g)).toHaveLength(1);
    expect([...first.shown, ...second.shown].map(n => n.tag)).toEqual([approval.id]);
    expect([...first.toasts, ...second.toasts]).toEqual([]);
    deliver(second, reqEvent({ ...approval, status: "answered" }));
    expect(render()).not.toContain(">批准派出</button>");
    expect(second.shown).toEqual([]);
    original.clear();
    qc.clear();
  });

  it("live 之后新出现的请求弹一次系统通知；点击跳到对应页面", () => {
    const h = harness();
    expect(h.notifier.handleEvent(reqEvent({ id: "req_9", title: "要执行 npm test" }))).toBe("system");
    expect(h.shown).toEqual([{ tag: "req_9", title: "Agent 审批 · 前端 Dot", body: "要执行 npm test", href: "#/inbox" }]);
    h.clicks[0]!();
    expect(h.opened).toEqual(["#/inbox"]);
    // 同一个请求后来又更新了一次（还是 pending）：不再弹
    expect(h.notifier.handleEvent(reqEvent({ id: "req_9", title: "要执行 npm test（提醒）" }))).toBe("none");
    expect(h.shown).toHaveLength(1);
  });

  it("回放阶段一律不弹", () => {
    const h = harness();
    h.state.live = false;
    expect(h.notifier.handleEvent(reqEvent({ id: "req_r" }))).toBe("none");
    h.state.live = true;
    expect(h.notifier.handleEvent(reqEvent({ id: "req_r2" }))).toBe("system");
    expect(h.shown.map((x) => x.tag)).toEqual(["req_r2"]);
  });

  it("事件来之前就在缓存里的（打开网页前就有的待处理请求）不弹", () => {
    const h = harness();
    h.state.known.add("req_old");
    expect(h.notifier.handleEvent(reqEvent({ id: "req_old" }))).toBe("none");
    expect(h.shown).toHaveLength(0);
  });

  it("只有负责的标签页弹系统通知；两个标签页共用一份已弹编号", () => {
    const storage = memStorage();
    const leader = harness(storage);
    const other = harness(storage);
    other.state.leader = false;
    const e = reqEvent({ id: "req_two" });
    expect(other.notifier.handleEvent(e)).toBe("none");
    expect(leader.notifier.handleEvent(e)).toBe("system");
    expect(leader.shown).toHaveLength(1);
    expect(other.shown).toHaveLength(0);
  });

  it("有焦点的标签页给页内提示，没焦点的负责标签页这时不弹系统通知", () => {
    const storage = memStorage();
    const front = harness(storage);
    front.state.leader = false;
    front.state.focused = true;
    const back = harness(storage);
    back.state.otherFocused = true;
    const e = ntfEvent({ id: "ntf_x", kind: "dot_error", title: "模型接口回了 500" });
    expect(back.notifier.handleEvent(e)).toBe("none");
    expect(front.notifier.handleEvent(e)).toBe("toast");
    expect(front.toasts).toEqual([{ tag: "ntf_x", title: "Dot 出错 · 前端 Dot", body: "模型接口回了 500", href: "#/dots/dot_1" }]);
    expect(back.shown).toHaveLength(0);
  });

  it("分类关着的不弹，也不记成已弹（之后开了分类，别的编号照常弹）", () => {
    const h = harness();
    h.state.settings = { ...N, dotQuestion: false };
    expect(h.notifier.handleEvent(reqEvent({ id: "q1", kind: "dot_question" }))).toBe("none");
    expect(h.notifier.handleEvent(reqEvent({ id: "a1", kind: "agent_question" }))).toBe("system");
  });

  it("密钥库：从开着变成锁定时弹一次；打开网页时就锁着的不弹", () => {
    const h = harness();
    expect(h.notifier.noteGate("locked", 10)).toBe("none");
    expect(h.notifier.noteGate("open", 11)).toBe("none");
    expect(h.notifier.noteGate("locked", 12)).toBe("system");
    expect(h.shown[0]).toMatchObject({ tag: "vault-locked:12", title: "密钥库已锁定" });
    expect(h.notifier.noteGate("locked", 12)).toBe("none");
    expect(vaultLockedCandidate(null).tag).toBe("vault-locked:0");
  });

  it("缓存里没有设置：先去服务端拉，按拉到的设置弹（服务端 kindOnly=true 时正文为空）", async () => {
    const qc = new QueryClient();
    const gets: string[] = [];
    const api = {
      get: async (path: string) => {
        gets.push(path);
        return { ...DEFAULT_SETTINGS, notify: { ...DEFAULT_SETTINGS.notify, kindOnly: true } };
      },
    } as unknown as ApiClient;
    const h = harness();
    const source = notifySettingsSource(qc, api);
    const notifier = new Notifier({ ...h.deps, ...source });
    expect(qc.getQueryData(qk.settings())).toBeUndefined();
    expect(notifier.handleEvent(reqEvent({ id: "req_k", title: "要执行 rm -rf build" }))).toBe("deferred");
    await notifier.settled;
    expect(gets).toEqual(["/settings"]);
    expect(h.shown).toEqual([{ tag: "req_k", title: "Agent 审批 · 前端 Dot", body: "", href: "#/inbox" }]);
    // 拉到的设置进了缓存：下一条直接用，不再拉
    expect(notifier.handleEvent(reqEvent({ id: "req_k2", title: "第二条" }))).toBe("system");
    expect(h.shown[1]!.body).toBe("");
    expect(gets).toHaveLength(1);
  });

  it("缓存里没有设置、服务端关了这一类：不弹；拉不到设置时也不弹（不退回默认值）", async () => {
    const qc = new QueryClient();
    const off = { ...DEFAULT_SETTINGS, notify: { ...DEFAULT_SETTINGS.notify, pendingRequests: false } };
    const h = harness();
    const n1 = new Notifier({ ...h.deps, ...notifySettingsSource(qc, { get: async () => off } as unknown as ApiClient) });
    expect(n1.handleEvent(reqEvent({ id: "req_off" }))).toBe("deferred");
    await n1.settled;
    expect(h.shown).toEqual([]);
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const failing = {
      get: async () => {
        throw new Error("连不上");
      },
    } as unknown as ApiClient;
    const n2 = new Notifier({ ...h.deps, ...notifySettingsSource(qc2, failing) });
    expect(n2.handleEvent(reqEvent({ id: "req_fail" }))).toBe("deferred");
    await n2.settled;
    expect(h.shown).toEqual([]);
  });
});

describe("浏览器那一半的纯逻辑", () => {
  it("只弹新出现的：按待处理请求、未读通知的缓存判断", () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.requests({ status: "pending" }), { items: [request({ id: "req_old" })] });
    qc.setQueryData(qk.notifications({ status: "unread" }), { items: [notification({ id: "ntf_old" })] });
    const c = candidateOf(reqEvent({ id: "req_old" }))!;
    expect(knownInCache(qc, c)).toBe(true);
    expect(knownInCache(qc, { ...c, tag: "req_new" })).toBe(false);
    expect(knownInCache(qc, { ...c, source: "notification", tag: "ntf_old" })).toBe(true);
    expect(knownInCache(qc, { ...c, source: "turn", tag: "req_old" })).toBe(false);
  });

  it("焦点信标：别的标签页 5 秒内续过才算有焦点，自己的不算", () => {
    const s = memStorage();
    s.setItem(FOCUS_KEY, JSON.stringify({ tab: "A", at: 1_000 }));
    expect(otherTabFocused(s, "B", 1_000 + FOCUS_STALE_MS - 1)).toBe(true);
    expect(otherTabFocused(s, "B", 1_000 + FOCUS_STALE_MS)).toBe(false);
    expect(otherTabFocused(s, "A", 1_500)).toBe(false);
    s.setItem(FOCUS_KEY, "坏了");
    expect(otherTabFocused(s, "B", 1_500)).toBe(false);
    expect(otherTabFocused(null, "B", 1_500)).toBe(false);
  });

  it("页内提示同一个编号只留一条，最多四条", () => {
    const store = createToastStore();
    for (let i = 0; i < TOAST_MAX + 2; i++) pushToast(store, { tag: `t${i}`, title: "x", body: "", href: "#/inbox" });
    pushToast(store, { tag: "t5", title: "新的", body: "", href: "#/inbox" });
    expect(store.get().map((x) => x.tag)).toEqual(["t2", "t3", "t4", "t5"]);
    expect(store.get().at(-1)?.title).toBe("新的");
    dropToast(store, "t3");
    expect(store.get().map((x) => x.tag)).toEqual(["t2", "t4", "t5"]);
  });

  it("只是告诉你一声的通知种类都不弹；任务单结束要弹，也算进标题计数（审查 F-NT-1）", () => {
    for (const k of INFORMATIONAL_KINDS) expect(NOTIFICATION_CATEGORY[k]).toBeUndefined();
    expect(INFORMATIONAL_KINDS.has("work_order_closed")).toBe(false);
  });
});

describe("分类和文字只有一份：contracts 的 notify.ts（m6-spec 5.8、不变量 11）", () => {
  it("通知用到的种类文字和网页 i18n 的原话一致", () => {
    expect(NOTIFY_TEXT.requestKind).toEqual(requestKind);
    expect(NOTIFY_TEXT.notificationKind).toEqual(notificationKind);
    expect(NOTIFY_TEXT.turnStatus).toEqual(turnStatus);
    expect(NOTIFY_TEXT.kind).toEqual(notifyText.kind);
    expect(NOTIFY_TEXT.vaultLockedBody).toBe(notifyText.vaultLockedBody);
    expect(NOTIFY_TEXT.agentTurnBody("修登录页", "失败")).toBe(notifyText.agentTurnBody("修登录页", "失败"));
  });

  it("服务拼的链接（NOTIFY_LINKS，托盘气泡用）和网页 router 的一样", () => {
    for (const id of ["dot_1", "a/b c", "工单#1"]) {
      expect(NOTIFY_LINKS.dot(id)).toBe(links.dot(id));
      expect(NOTIFY_LINKS.agent(id)).toBe(links.agent(id));
      expect(NOTIFY_LINKS.workOrder(id)).toBe(links.workOrder(id));
    }
    expect(NOTIFY_LINKS.inbox()).toBe(links.inbox());
  });

  it("网页这边的 candidateOf、shownOf 就是 contracts 的那份（只是链接按 router 拼）", () => {
    const e = ntfEvent({ id: "ntf_x", kind: "dot_error", dotId: "dot_9", title: "  出错了\n第二行 " });
    expect(candidateOf(e)).toEqual(notifyCandidateOf(e, () => null, NOTIFY_LINKS));
    const c = candidateOf(e)!;
    expect(shownOf(c, { ...N, kindOnly: true }, () => "研究")).toEqual(notifyShownOf(c, { ...N, kindOnly: true }, () => "研究"));
  });
});
