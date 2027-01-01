// SPDX-License-Identifier: GPL-3.0-or-later
// 极简的 hash 路由：#/dots/<id>、#/agents/<id>?dot=…、#/inbox、#/settings/<section>，
// 以及里程碑 2 的 #/hierarchy、#/work-orders/<id>、#/info/<id>（m2-spec 8.2），
// 里程碑 3 的 #/memory、#/memory/<dotId>[/<记忆编号>|/new][?tab=history]、#/memory/profile[?tab=history]（m3-spec 9.2）。
import { useMemo, useSyncExternalStore } from "react";

/**
 * runtimes 是里程碑 4 的"外部智能体"；codex 是它以前（"系统和 Codex"）的地址，旧链接照样打开"外部智能体"。
 * shortcuts 是快捷键（D-278，只存在这个浏览器里）。
 * 里程碑 5（m5-spec 11.2）：notify 通知（第 8 节）、brain Dot 的大脑（dotBrain.*）、tokens API 令牌（第 5 节；itemId 是 new 或令牌编号，在抽屉里打开新建、详情）、
 * budget 预算（runaway.dailyCostUsd 和 budget.*，第 6.4 节），vault 密钥库（第 9 节），datadir 数据目录（第 10 节）。
 * 里程碑 7（m7-spec 13.1）：machines 机器（itemId 是 new 或机器编号）。
 */
export const SETTINGS_SECTIONS = [
  "general",
  "shortcuts",
  "notify",
  "private-bots",
  "providers",
  "machines",
  "private-console",
  "execution",
  "projects",
  "workspaces",
  "runtimes",
  "codex",
  "dots",
  "brain",
  "approval-review",
  "skills",
  "models",
  "budget",
  "quotas",
  "patrol",
  "schedules",
  "info",
  "memory",
  "tokens",
  "vault",
  "datadir",
  "purge",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export interface AgentFilter {
  dotId?: string;
  workOrderId?: string;
  status?: string;
  /** none：没有 Dot 的（你直接建的，m2-spec 6.1）。 */
  owner?: "none";
  /** "1"：交接过来、还没挂任务单、没归档的（m2-spec 2.3，lib/status.ts 的 isUntrackedAgent）。 */
  untracked?: "1";
}

/** 已结束的任务单看多久以内的。 */
export const CLOSED_WITHIN = ["1d", "7d", "30d", "all"] as const;
export type ClosedWithin = (typeof CLOSED_WITHIN)[number];

export interface WorkOrderFilter {
  /** 办理的 Dot。 */
  dotId?: string;
  /** 下单的总 Dot。 */
  issuerDotId?: string;
  origin?: "user" | "dot";
  /** 已结束一栏的时间范围，默认 7d。 */
  closed?: ClosedWithin;
}

export interface InfoFilter {
  dotId?: string;
  status?: string;
}

/** 定时任务页的筛选（m5-spec 11.2）：按 Dot。 */
export interface ScheduleFilter {
  dotId?: string;
}

/** 新建 Dot 时带的参数：建总 Dot，或者照总 Dot 的建议建（m2-spec 3.2）。 */
export interface DotCreateParams {
  role?: "chief";
  template?: "computer-assistant";
  /** dot_proposal 请求的编号。 */
  proposal?: string;
}

export interface ActivityReplyTarget {
  dotId: string; kind: "order" | "request" | "dialogue" | "schedule"; id: string; orderId: string; revision: number;
}

export type Route =
  | { page: "dots"; dotId: string | null; sessionId: string | null; creating: boolean; create?: DotCreateParams; activityReply?: ActivityReplyTarget }
  | { page: "agents"; agentId: string | null; filter: AgentFilter; creating?: true }
  | { page: "hierarchy" }
  | { page: "workOrders"; workOrderId: string | null; filter: WorkOrderFilter; showConfig?: true }
  | { page: "info"; infoTaskId: string | null; filter: InfoFilter }
  | { page: "inbox" }
  | { page: "activity"; dotId?: string }
  /**
   * 里程碑 5 的定时任务页（m5-spec 7、11.2）：scheduleId 是打开看、改的那个；creating 是新建；
   * requestId 是"改了再批"：照 Dot 的 schedule_request 预填，提交是带 fromRequestId 的 schedule.create。
   */
  | { page: "schedules"; scheduleId: string | null; filter: ScheduleFilter; creating?: true; requestId?: string }
  | { page: "memory"; target: MemoryTarget }
  | { page: "settings"; section: SettingsSection; itemId: string | null };

/**
 * 记忆页选中的东西（m3-spec 9.2）：什么都没选；用户档案；一个 Dot 的记忆（memoryId 是选中的那条，
 * "new" 是新建）。history：看历史标签页（档案的历史；Dot 选了一条记忆时是那一条的历史，没选时是整个仓库的）。
 */
export type MemoryTarget =
  | { kind: "none" }
  | { kind: "profile"; history: boolean }
  | { kind: "dot"; dotId: string; memoryId: string | null; creating: boolean; history: boolean };

const DEFAULT_ROUTE: Route = { page: "dots", dotId: null, sessionId: null, creating: false };

function dec(s: string | undefined): string | null {
  if (!s) return null;
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

function setIf<T extends object, K extends keyof T>(obj: T, key: K, value: T[K] | null | undefined): void {
  if (value !== null && value !== undefined && value !== "") obj[key] = value;
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, "");
  const [pathPart = "", queryPart = ""] = raw.split("?", 2);
  const parts = pathPart.split("/").filter(Boolean);
  const q = new URLSearchParams(queryPart);
  switch (parts[0]) {
    case undefined:
    case "dots": {
      if (parts[1] === "new") {
        const create: DotCreateParams = {};
        if (q.get("role") === "chief") create.role = "chief";
        if (q.get("template") === "computer-assistant") create.template = "computer-assistant";
        setIf(create, "proposal", q.get("proposal"));
        const route: Route = { page: "dots", dotId: null, sessionId: null, creating: true };
        if (create.role || create.proposal || create.template) route.create = create;
        return route;
      }
      const dotId = dec(parts[1]);
      const sessionId = parts[2] === "sessions" ? dec(parts[3]) : null;
      const kind = q.get("activityKind");
      const activityId = q.get("activity");
      const orderId = q.get("replyOrder");
      const revision = Number(q.get("replyRevision"));
      const activityReply: ActivityReplyTarget | undefined = dotId && !sessionId && activityId && orderId &&
        (kind === "order" || kind === "request" || kind === "dialogue" || kind === "schedule") && Number.isSafeInteger(revision) && revision > 0
        ? { dotId, kind, id: activityId, orderId, revision } : undefined;
      return { page: "dots", dotId, sessionId, creating: false, ...(activityReply && { activityReply }) };
    }
    case "agents": {
      const filter: AgentFilter = {};
      setIf(filter, "dotId", q.get("dot"));
      setIf(filter, "workOrderId", q.get("wo"));
      setIf(filter, "status", q.get("status"));
      if (q.get("owner") === "none") filter.owner = "none";
      if (q.get("untracked") === "1") filter.untracked = "1";
      if (parts[1] === "new") return { page: "agents", agentId: null, filter, creating: true };
      return { page: "agents", agentId: dec(parts[1]), filter };
    }
    case "hierarchy":
      return { page: "hierarchy" };
    case "work-orders": {
      const filter: WorkOrderFilter = {};
      setIf(filter, "dotId", q.get("dot"));
      setIf(filter, "issuerDotId", q.get("issuer"));
      const origin = q.get("origin");
      if (origin === "user" || origin === "dot") filter.origin = origin;
      const closed = q.get("closed");
      if (closed && (CLOSED_WITHIN as readonly string[]).includes(closed)) filter.closed = closed as ClosedWithin;
      return { page: "workOrders", workOrderId: dec(parts[1]), filter, ...(parts[1] && q.get("config") === "1" ? { showConfig: true } : {}) };
    }
    case "info": {
      const filter: InfoFilter = {};
      setIf(filter, "dotId", q.get("dot"));
      setIf(filter, "status", q.get("status"));
      return { page: "info", infoTaskId: dec(parts[1]), filter };
    }
    case "inbox":
      return { page: "inbox" };
    case "activity":
      return { page: "activity", ...(q.get("dot") && { dotId: q.get("dot")! }) };
    case "schedules": {
      const filter: ScheduleFilter = {};
      setIf(filter, "dotId", q.get("dot"));
      if (parts[1] === "new") {
        const requestId = q.get("request");
        return requestId ? { page: "schedules", scheduleId: null, filter, creating: true, requestId } : { page: "schedules", scheduleId: null, filter, creating: true };
      }
      return { page: "schedules", scheduleId: dec(parts[1]), filter };
    }
    case "memory": {
      const history = q.get("tab") === "history";
      if (parts[1] === "profile") return { page: "memory", target: { kind: "profile", history } };
      const dotId = dec(parts[1]);
      if (!dotId) return { page: "memory", target: { kind: "none" } };
      const creating = parts[2] === "new";
      const memoryId = creating ? null : dec(parts[2]);
      return { page: "memory", target: { kind: "dot", dotId, memoryId, creating, history: history && !creating } };
    }
    case "settings": {
      // 旧收藏保留单号。无单号时只打开常规页中的方案与历史记录。
      if (parts[1] === "config-changes") {
        const workOrderId = dec(parts[2]);
        return workOrderId ? { page: "workOrders", workOrderId, filter: {}, showConfig: true }
          : { page: "settings", section: "general", itemId: "ai" };
      }
      const s = parts[1] as SettingsSection | undefined;
      const section = s && (SETTINGS_SECTIONS as readonly string[]).includes(s) ? s : "general";
      return { page: "settings", section, itemId: dec(parts[2]) };
    }
    default:
      return DEFAULT_ROUTE;
  }
}

const enc = encodeURIComponent;

function withQuery(base: string, q: URLSearchParams): string {
  const qs = q.toString();
  return qs ? `${base}?${qs}` : base;
}

export function hrefFor(route: Route): string {
  switch (route.page) {
    case "dots":
      if (route.creating) {
        const q = new URLSearchParams();
        if (route.create?.role) q.set("role", route.create.role);
        if (route.create?.proposal) q.set("proposal", route.create.proposal);
        if (route.create?.template) q.set("template", route.create.template);
        return withQuery("#/dots/new", q);
      }
      if (!route.dotId) return "#/dots";
      if (route.sessionId) return `#/dots/${enc(route.dotId)}/sessions/${enc(route.sessionId)}`;
      if (route.activityReply) {
        const target = route.activityReply;
        return withQuery(`#/dots/${enc(route.dotId)}`, new URLSearchParams({ activityKind: target.kind, activity: target.id,
          replyOrder: target.orderId, replyRevision: String(target.revision) }));
      }
      return `#/dots/${enc(route.dotId)}`;
    case "agents": {
      const q = new URLSearchParams();
      if (route.filter.dotId) q.set("dot", route.filter.dotId);
      if (route.filter.workOrderId) q.set("wo", route.filter.workOrderId);
      if (route.filter.status) q.set("status", route.filter.status);
      if (route.filter.owner) q.set("owner", route.filter.owner);
      if (route.filter.untracked) q.set("untracked", route.filter.untracked);
      const base = route.creating ? "#/agents/new" : route.agentId ? `#/agents/${enc(route.agentId)}` : "#/agents";
      return withQuery(base, q);
    }
    case "hierarchy":
      return "#/hierarchy";
    case "workOrders": {
      const q = new URLSearchParams();
      if (route.filter.dotId) q.set("dot", route.filter.dotId);
      if (route.showConfig) q.set("config", "1");
      if (route.filter.issuerDotId) q.set("issuer", route.filter.issuerDotId);
      if (route.filter.origin) q.set("origin", route.filter.origin);
      if (route.filter.closed) q.set("closed", route.filter.closed);
      return withQuery(route.workOrderId ? `#/work-orders/${enc(route.workOrderId)}` : "#/work-orders", q);
    }
    case "info": {
      const q = new URLSearchParams();
      if (route.filter.dotId) q.set("dot", route.filter.dotId);
      if (route.filter.status) q.set("status", route.filter.status);
      return withQuery(route.infoTaskId ? `#/info/${enc(route.infoTaskId)}` : "#/info", q);
    }
    case "inbox":
      return "#/inbox";
    case "activity":
      return withQuery("#/activity", new URLSearchParams(route.dotId ? { dot: route.dotId } : {}));
    case "schedules": {
      const q = new URLSearchParams();
      if (route.filter.dotId) q.set("dot", route.filter.dotId);
      if (route.creating && route.requestId) q.set("request", route.requestId);
      const base = route.creating ? "#/schedules/new" : route.scheduleId ? `#/schedules/${enc(route.scheduleId)}` : "#/schedules";
      return withQuery(base, q);
    }
    case "memory": {
      const m = route.target;
      if (m.kind === "none") return "#/memory";
      const tab = m.history ? "?tab=history" : "";
      if (m.kind === "profile") return `#/memory/profile${tab}`;
      if (m.creating) return `#/memory/${enc(m.dotId)}/new`;
      return `${m.memoryId ? `#/memory/${enc(m.dotId)}/${enc(m.memoryId)}` : `#/memory/${enc(m.dotId)}`}${tab}`;
    }
    case "settings":
      return route.itemId ? `#/settings/${route.section}/${enc(route.itemId)}` : `#/settings/${route.section}`;
  }
}

/** 常用链接。 */
export const links = {
  dots: () => "#/dots",
  newDot: (create?: DotCreateParams) => hrefFor({ page: "dots", dotId: null, sessionId: null, creating: true, create }),
  dot: (dotId: string, sessionId?: string | null) =>
    hrefFor({ page: "dots", dotId, sessionId: sessionId ?? null, creating: false }),
  agent: (agentId: string) => hrefFor({ page: "agents", agentId, filter: {} }),
  agents: (filter: AgentFilter = {}) => hrefFor({ page: "agents", agentId: null, filter }),
  newAgent: () => hrefFor({ page: "agents", agentId: null, filter: {}, creating: true }),
  hierarchy: () => "#/hierarchy",
  workOrders: (filter: WorkOrderFilter = {}) => hrefFor({ page: "workOrders", workOrderId: null, filter }),
  workOrder: (workOrderId: string) => hrefFor({ page: "workOrders", workOrderId, filter: {} }),
  infoTasks: (filter: InfoFilter = {}) => hrefFor({ page: "info", infoTaskId: null, filter }),
  infoTask: (infoTaskId: string) => hrefFor({ page: "info", infoTaskId, filter: {} }),
  inbox: () => "#/inbox",
  activity: (dotId?: string) => hrefFor({ page: "activity", ...(dotId && { dotId }) }),
  activityReply: (target: ActivityReplyTarget) => hrefFor({ page: "dots", dotId: target.dotId, sessionId: null, creating: false, activityReply: target }),
  schedules: (filter: ScheduleFilter = {}) => hrefFor({ page: "schedules", scheduleId: null, filter }),
  schedule: (scheduleId: string, filter: ScheduleFilter = {}) => hrefFor({ page: "schedules", scheduleId, filter }),
  newSchedule: (filter: ScheduleFilter = {}) => hrefFor({ page: "schedules", scheduleId: null, filter, creating: true }),
  /** "改了再批"：照申请预填的表单。 */
  approveSchedule: (requestId: string) => hrefFor({ page: "schedules", scheduleId: null, filter: {}, creating: true, requestId }),
  memory: () => "#/memory",
  /** 一个 Dot 的记忆；给了 memoryId 就选中那一条。 */
  memoryOf: (dotId: string, memoryId?: string | null, history = false) =>
    hrefFor({ page: "memory", target: { kind: "dot", dotId, memoryId: memoryId ?? null, creating: false, history } }),
  newMemory: (dotId: string) => hrefFor({ page: "memory", target: { kind: "dot", dotId, memoryId: null, creating: true, history: false } }),
  profile: (history = false) => hrefFor({ page: "memory", target: { kind: "profile", history } }),
  settings: (section: SettingsSection, itemId?: string | null) =>
    hrefFor({ page: "settings", section, itemId: itemId ?? null }),
};

function subscribe(cb: () => void): () => void {
  window.addEventListener("hashchange", cb);
  return () => window.removeEventListener("hashchange", cb);
}

function snapshot(): string {
  return window.location.hash;
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, snapshot, () => "");
  return useMemo(() => parseHash(hash), [hash]);
}

export function navigate(href: string): void {
  if (window.location.hash !== href) window.location.hash = href;
}
