// SPDX-License-Identifier: GPL-3.0-or-later
// 系统通知（m5-spec 第 8 节，D-301）：事件流进入 live 之后，新出现的待处理请求、要注意的通知等按分类弹浏览器的系统通知。
// - 回放阶段一律不弹（LiveEvents.isLive() 只在 synchronized 之后为 true，断线重连回放时又是 false）；
// - 同一时刻只有一个标签页弹：Web Locks（navigator.locks）选出的那个；没有 Web Locks 的浏览器每个标签页都算，
//   靠 localStorage 里最近 500 个已弹编号去重；
// - 页面在前台而且有焦点时（settings.notify.suppressWhenFocused），只显示页内提示；
// - 标题"种类 · Dot 名"，正文是请求或通知的一行标题（≤120 字），纯文本；kindOnly 时不写正文；
// - 点击把窗口拉到前面，跳到对应页面。
// candidateOf、decide 是纯函数（测试直接调）；Notifier 把浏览器的东西都从 deps 注入。
import type { Agent, Delivery, Notification, NotificationKind, Request, Settings, StoredEvent } from "@opendots/contracts";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { label, notificationKind, notifyText, requestKind, turnStatus } from "../i18n/zh.ts";
import { links } from "./router.ts";

export type NotifySettings = Settings["notify"];
/** settings.notify 里的分类开关（不含 suppressWhenFocused、kindOnly 两个选项）。 */
export type NotifyCategory = Exclude<keyof NotifySettings, "suppressWhenFocused" | "kindOnly">;

export const NOTIFY_CATEGORIES: readonly NotifyCategory[] = [
  "pendingRequests",
  "dotQuestion",
  "workOrderFinished",
  "dotTrouble",
  "budget",
  "vault",
  "scheduleFired",
  "agentTurnEnded",
];

/** 通知的种类 → 分类（第 8.2 节的表）。表里没有的种类不弹系统通知，只进收件箱。 */
export const NOTIFICATION_CATEGORY: Partial<Record<NotificationKind, NotifyCategory>> = {
  work_order_closed: "workOrderFinished",
  dot_auto_paused: "dotTrouble",
  dot_error: "dotTrouble",
  context_full: "dotTrouble",
  compaction_failed: "dotTrouble",
  dot_builtin_tool: "dotTrouble",
  budget_warning: "budget",
  budget_reached: "budget",
  work_order_budget_reached: "budget",
  schedule_missed: "budget",
  cost_untracked: "budget",
  price_unknown: "budget",
  vault_unlock_failures: "vault",
};

/**
 * 不算"需要注意"的未读通知（标题计数、角标不算它们，第 8.4 节）：只是告诉你一声、不用你做什么的。
 * 规格没列哪些算，这里按"不用你动手"挑（交回报告"和 spec 不一样的地方"）。
 */
export const INFORMATIONAL_KINDS: ReadonlySet<NotificationKind> = new Set<NotificationKind>([
  "restart_summary",
  "driver_version",
  "budget_resumed",
  "agent_update",
  "user_profile_changed",
  "api_token_claimed",
  "work_order_closed",
]);

/** 一条要弹的东西。tag 是请求或通知的编号（同一个编号只弹一次）。 */
export interface NotifyCandidate {
  tag: string;
  category: NotifyCategory;
  /** 种类的文字（标题的前半）。 */
  kind: string;
  dotId: string | null;
  /** 一行标题（正文）。 */
  line: string;
  href: string;
}

/** 真正显示出来的：标题、正文（kindOnly 时为空）、点了去哪。 */
export interface NotifyShown {
  tag: string;
  title: string;
  body: string;
  href: string;
}

export const BODY_MAX = 120;

/** 一行纯文本：空白合成一个空格，超过 120 个字（按码点）截断加"…"。 */
export function oneLine(text: string, max = BODY_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}

function notificationHref(n: Notification, category: NotifyCategory): string {
  if (n.workOrderId) return links.workOrder(n.workOrderId);
  if (n.kind === "schedule_missed") return links.schedules(n.dotId ? { dotId: n.dotId } : {});
  if (category === "vault") return links.settings("vault");
  if (n.dotId) return links.dot(n.dotId);
  return links.inbox();
}

const TERMINAL_TURN = new Set(["completed", "interrupted", "failed"]);

/**
 * 事件 → 要弹的东西（还没看开关、去重、焦点）。agentName 用来写 Agent 一轮结束的正文。
 * - 请求：状态是 pending 的；dot_question 归"Dot 提问"，其余归"待你处理"（和侧栏一样，所有待处理的都算）。
 * - 通知：未读的，按 NOTIFICATION_CATEGORY 归类。
 * - 投递：定时任务叫醒 Dot 的（scheduled_task）。
 * - Agent 的一轮：结束了的（完成、被打断、失败）。
 */
export function candidateOf(event: StoredEvent, agentName: (id: string) => string | null = () => null): NotifyCandidate | null {
  const body = event.body;
  switch (body.type) {
    case "request.updated": {
      const r: Request = body.payload;
      if (r.status !== "pending") return null;
      const category: NotifyCategory = r.kind === "dot_question" ? "dotQuestion" : "pendingRequests";
      return { tag: r.id, category, kind: label(requestKind, r.kind), dotId: r.dotId, line: oneLine(r.title), href: links.inbox() };
    }
    case "notification.updated": {
      const n: Notification = body.payload;
      if (n.status !== "unread") return null;
      const category = NOTIFICATION_CATEGORY[n.kind];
      if (!category) return null;
      return { tag: n.id, category, kind: label(notificationKind, n.kind), dotId: n.dotId, line: oneLine(n.title), href: notificationHref(n, category) };
    }
    case "delivery.updated": {
      const d: Delivery = body.payload;
      if (d.kind !== "scheduled_task" || d.status === "dropped") return null;
      return { tag: d.id, category: "scheduleFired", kind: notifyText.kind.scheduleFired, dotId: d.dotId, line: oneLine(d.text), href: links.dot(d.dotId) };
    }
    case "agent_turn.updated": {
      const turn = body.payload;
      if (!TERMINAL_TURN.has(turn.status)) return null;
      const name = agentName(turn.agentId) ?? "Agent";
      return {
        tag: turn.id,
        category: "agentTurnEnded",
        kind: notifyText.kind.agentTurnEnded,
        dotId: turn.dotId ?? null,
        line: oneLine(notifyText.agentTurnBody(name, label(turnStatus, turn.status))),
        href: links.agent(turn.agentId),
      };
    }
    default:
      return null;
  }
}

/** 密钥库锁着（GET /system 的 gate 是 locked）：tag 带上当时的事件序号，同一次锁定各个标签页算同一条。 */
export function vaultLockedCandidate(seq: number | null): NotifyCandidate {
  return {
    tag: `vault-locked:${seq ?? 0}`,
    category: "vault",
    kind: notifyText.kind.vaultLocked,
    dotId: null,
    line: notifyText.vaultLockedBody,
    href: links.settings("vault"),
  };
}

export function shownOf(c: NotifyCandidate, settings: NotifySettings, dotName: (id: string) => string | null): NotifyShown {
  const name = c.dotId ? dotName(c.dotId) : null;
  return { tag: c.tag, title: name ? `${c.kind} · ${name}` : c.kind, body: settings.kindOnly ? "" : c.line, href: c.href };
}

export type NotifyAction = "none" | "system" | "toast";

/** 开关、焦点、权限 → 怎么弹。没开的分类不弹；前台有焦点且 suppressWhenFocused 时页内提示；没权限时只在前台给页内提示。 */
export function decide(category: NotifyCategory, settings: NotifySettings, focused: boolean, permission: NotificationPermission | "unsupported"): NotifyAction {
  if (!settings[category]) return "none";
  if (focused && settings.suppressWhenFocused) return "toast";
  if (permission === "granted") return "system";
  return focused ? "toast" : "none";
}

// ---------- 去重：localStorage 里最近 500 个已弹编号 ----------

export const SEEN_KEY = "opendots.notify.seen";
export const SEEN_MAX = 500;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function readSeen(storage: KeyValueStorage | null, memory: string[]): string[] {
  if (!storage) return memory;
  try {
    const v = JSON.parse(storage.getItem(SEEN_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 没弹过就记下并返回 true；弹过返回 false。存不下（隐私模式）时退回只记在内存里。 */
export function markSeen(storage: KeyValueStorage | null, memory: string[], tag: string): boolean {
  const seen = readSeen(storage, memory);
  if (seen.includes(tag)) return false;
  const next = [...seen, tag].slice(-SEEN_MAX);
  memory.splice(0, memory.length, ...next);
  try {
    storage?.setItem(SEEN_KEY, JSON.stringify(next));
  } catch {
    // 存不下就只记在内存里
  }
  return true;
}

// ---------- 通知器 ----------

export interface NotifierDeps {
  isLive(): boolean;
  settings(): NotifySettings | undefined;
  dotName(id: string): string | null;
  agentName(id: string): string | null;
  storage: KeyValueStorage | null;
  /** 页面在前台而且有焦点。 */
  focused(): boolean;
  permission(): NotificationPermission | "unsupported";
  /** 这个标签页是不是负责弹的那个（Web Locks 选出来的；没有 Web Locks 时一律 true）。 */
  isLeader(): boolean;
  /** 弹系统通知，点击时调 onClick。 */
  showSystem(n: NotifyShown, onClick: () => void): void;
  toast(n: NotifyShown): void;
  /** 点击：窗口拉到前面，跳到 href。 */
  open(href: string): void;
}

export class Notifier {
  private readonly memory: string[] = [];
  constructor(private readonly deps: NotifierDeps) {}

  /** 事件流的每个事件都过一遍（回放的在这里挡掉）。 */
  handleEvent(event: StoredEvent): void {
    if (!this.deps.isLive()) return;
    const c = candidateOf(event, (id) => this.deps.agentName(id));
    if (c) this.offer(c);
  }

  /** 关口变成 locked 时调（App 看 GET /system）。 */
  noteGate(gate: string | undefined, seq: number | null): void {
    if (gate === "locked") this.offer(vaultLockedCandidate(seq));
  }

  offer(c: NotifyCandidate): NotifyAction {
    const d = this.deps;
    const settings = d.settings() ?? DEFAULT_SETTINGS.notify;
    const focused = d.focused();
    const action = decide(c.category, settings, focused, d.permission());
    if (action === "none") return "none";
    // 页内提示每个标签页自己显示（只有有焦点的那个会走到这里）；系统通知只由负责的标签页弹、全局去重
    if (action === "system") {
      if (!d.isLeader()) return "none";
      if (!markSeen(d.storage, this.memory, c.tag)) return "none";
      const shown = shownOf(c, settings, d.dotName);
      d.showSystem(shown, () => d.open(shown.href));
      return "system";
    }
    if (!markSeen(d.storage, this.memory, c.tag)) return "none";
    d.toast(shownOf(c, settings, d.dotName));
    return "toast";
  }
}

/** Agent 列表缓存里取名字用。 */
export type AgentLike = Pick<Agent, "id" | "title">;
