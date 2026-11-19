// SPDX-License-Identifier: GPL-3.0-or-later
// 系统通知（m5-spec 第 8 节）：事件流进入 live 之后，新出现的待处理请求、要注意的通知等按分类弹浏览器的系统通知。
// - 回放阶段一律不弹（LiveEvents.isLive() 只在 synchronized 之后为 true，断线重连回放时又是 false）；
// - 只弹"新出现的"：事件来之前缓存里已经有的待处理请求、未读通知不算（deps.known）；
// - 同一时刻只有一个标签页弹：Web Locks（navigator.locks）选出的那个；没有 Web Locks 的浏览器每个标签页都算，
//   靠 localStorage 里最近 500 个已弹编号去重；
// - 有标签页在前台而且有焦点时（settings.notify.suppressWhenFocused），那个标签页显示页内提示，谁都不弹系统通知；
// - 标题"种类 · Dot 名"，正文是请求或通知的一行标题（≤120 字），纯文本；kindOnly 时不写正文；
// - 点击把窗口拉到前面，跳到对应页面。
// candidateOf、decide 是纯函数（测试直接调）；Notifier 把浏览器的东西都从 deps 注入（lib/browserNotifier.ts 接上真的）。
import type { Delivery, Notification, NotificationKind, Request, Settings, StoredEvent } from "@opendots/contracts";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { label, notificationKind, notifyText, requestKind, turnStatus } from "../i18n/zh.ts";
import { links } from "./router.ts";

export type NotifySettings = Settings["notify"];
/** settings.notify 里的分类开关（不含 suppressWhenFocused、kindOnly 两个选项）。 */
export type NotifyCategory = Exclude<keyof NotifySettings, "suppressWhenFocused" | "kindOnly">;

/** 分类，按第 8.2 节表里的顺序（设置页照这个顺序列）。 */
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

/** 通知的种类 → 分类（第 8.2 节的表）。表里没有的种类不弹系统通知，只进收件箱（照样算进标题计数）。 */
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
 * 规格没列哪些算，这里按"不用你动手"挑（交回报告"和 spec 不一样的地方"）。任务单完成或失败要显示角标
 * （design 9.2、D-76 原话），不在这里（审查 F-NT-1）。令牌被领取（api_token_claimed）算：不是你做的就要去吊销（审查 F-NT-2）。
 * 你直接建的 Agent 的消息（agent_update）算不算，留给你拍板。
 */
export const INFORMATIONAL_KINDS: ReadonlySet<NotificationKind> = new Set<NotificationKind>([
  "restart_summary",
  "driver_version",
  "budget_resumed",
  "agent_update",
  "user_profile_changed",
]);

/** 要弹的东西是从哪来的：known 按它查缓存。 */
export type NotifySource = "request" | "notification" | "delivery" | "turn" | "vault";

/** 一条要弹的东西。tag 是请求或通知的编号（同一个编号只弹一次）。 */
export interface NotifyCandidate {
  tag: string;
  source: NotifySource;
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

/** 通知点了去哪：任务单的去任务单，Dot 的去 Dot，别的去收件箱。 */
function notificationHref(n: Notification): string {
  if (n.workOrderId) return links.workOrder(n.workOrderId);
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
      return { tag: r.id, source: "request", category, kind: label(requestKind, r.kind), dotId: r.dotId, line: oneLine(r.title), href: links.inbox() };
    }
    case "notification.updated": {
      const n: Notification = body.payload;
      if (n.status !== "unread") return null;
      const category = NOTIFICATION_CATEGORY[n.kind];
      if (!category) return null;
      return { tag: n.id, source: "notification", category, kind: label(notificationKind, n.kind), dotId: n.dotId, line: oneLine(n.title), href: notificationHref(n) };
    }
    case "delivery.updated": {
      const d: Delivery = body.payload;
      // 只在到点那一下弹：投递刚出现时是 pending 或 held。后来送到（delivered）的那次更新不弹，不然 Dot 暂停很久后恢复时
      // 会弹一条"定时任务到点"，像是又触发了一次（审查 F-NT-5）。同一个投递只弹一次，pending 之后的 delivered 也按编号去重。
      if (d.kind !== "scheduled_task" || (d.status !== "pending" && d.status !== "held")) return null;
      return {
        tag: d.id,
        source: "delivery",
        category: "scheduleFired",
        kind: notifyText.kind.scheduleFired,
        dotId: d.dotId,
        line: oneLine(d.text),
        href: links.dot(d.dotId),
      };
    }
    case "agent_turn.updated": {
      const turn = body.payload;
      if (!TERMINAL_TURN.has(turn.status)) return null;
      const name = agentName(turn.agentId) ?? "Agent";
      return {
        tag: turn.id,
        source: "turn",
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

/** 密钥库锁着（GET /system 的 gate 变成 locked）：tag 带上当时的事件序号，同一次锁定各个标签页算同一条。 */
export function vaultLockedCandidate(seq: number | null): NotifyCandidate {
  return {
    tag: `vault-locked:${seq ?? 0}`,
    source: "vault",
    category: "vault",
    kind: notifyText.kind.vaultLocked,
    dotId: null,
    line: notifyText.vaultLockedBody,
    // 密钥库的设置页还没有（归后面的块）：先去收件箱
    href: links.inbox(),
  };
}

/** 标题"种类 · Dot 名"（没有 Dot 的只写种类），正文一行；kindOnly 时正文为空。 */
export function shownOf(c: NotifyCandidate, settings: NotifySettings, dotName: (id: string) => string | null): NotifyShown {
  const name = c.dotId ? dotName(c.dotId) : null;
  return { tag: c.tag, title: name ? `${c.kind} · ${name}` : c.kind, body: settings.kindOnly ? "" : c.line, href: c.href };
}

export type NotifyAction = "none" | "system" | "toast";
/** offer 的结果：deferred 是缓存里没有设置，先去拉，拉到了再决定（Notifier.settled 等它做完）。 */
export type OfferResult = NotifyAction | "deferred";
export type PermissionState = NotificationPermission | "unsupported";

export interface FocusState {
  /** 这个标签页在前台而且有焦点。 */
  focused: boolean;
  /** 别的 OpenDots 标签页在前台而且有焦点（localStorage 里的焦点信标，lib/browserNotifier.ts）。 */
  otherFocused: boolean;
  permission: PermissionState;
}

/**
 * 开关、焦点、权限 → 怎么弹：
 * - 分类没开的不弹；
 * - 前台时不弹（suppressWhenFocused）：有焦点的标签页显示页内提示，别的标签页什么都不做；
 * - 否则有权限就弹系统通知（由负责的标签页弹）；没权限时有焦点的标签页给页内提示，没焦点就只剩标题计数。
 */
export function decide(category: NotifyCategory, settings: NotifySettings, s: FocusState): NotifyAction {
  if (!settings[category]) return "none";
  if (settings.suppressWhenFocused) {
    if (s.focused) return "toast";
    if (s.otherFocused) return "none";
  }
  if (s.permission === "granted") return "system";
  return s.focused ? "toast" : "none";
}

// ---------- 去重：localStorage 里最近 500 个已弹编号 ----------

export const SEEN_KEY = "opendots.notify.seen";
export const SEEN_MAX = 500;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function readSeen(storage: KeyValueStorage | null, memory: readonly string[]): string[] {
  if (!storage) return [...memory];
  try {
    const v = JSON.parse(storage.getItem(SEEN_KEY) ?? "[]") as unknown;
    const stored = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    // 存不下时（隐私模式、满了）只记在内存里：两边合起来算
    return [...new Set([...stored, ...memory])];
  } catch {
    return [...memory];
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
  /** 缓存里的 settings.notify；还没拉过（或者被清掉了）时是 undefined。 */
  settings(): NotifySettings | undefined;
  /**
   * 缓存里没有设置时先去服务端拉一次（m5-spec 8.2：开关存在服务端，所有浏览器共用）。拉到了再决定弹不弹；
   * 拉不到就不弹（不退回默认值：你关掉的分类、"只显示种类"都在服务端，猜错了会把正文弹出去）。
   * 不给时（测试）退回默认值。
   */
  loadSettings?(): Promise<NotifySettings>;
  dotName(id: string): string | null;
  agentName(id: string): string | null;
  /** 这一条在事件来之前就已经在缓存里（已经知道的待处理请求、未读通知）：不是新出现的。 */
  known(c: NotifyCandidate): boolean;
  storage: KeyValueStorage | null;
  /** 页面在前台而且有焦点。 */
  focused(): boolean;
  /** 别的标签页在前台而且有焦点。 */
  otherFocused(): boolean;
  permission(): PermissionState;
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
  private readonly deps: NotifierDeps;
  /** 上一次看到的关口（undefined 是还没看到过：第一次看到的锁定是打开页面前就有的，不弹）。 */
  private lastGate: string | undefined = undefined;

  constructor(deps: NotifierDeps) {
    this.deps = deps;
  }

  /**
   * 事件流的每个事件都过一遍：要在事件改缓存之前调（known 看的是事件来之前的缓存）。回放的在这里挡掉。
   */
  handleEvent(event: StoredEvent): OfferResult {
    if (!this.deps.isLive()) return "none";
    const c = candidateOf(event, (id) => this.deps.agentName(id));
    if (!c || this.deps.known(c)) return "none";
    return this.offer(c);
  }

  /** GET /system 的关口（App 里的 useGateNotice 调）：从别的状态变成 locked 时弹一次"密钥库已锁定"。 */
  noteGate(gate: string | undefined, seq: number | null): OfferResult {
    const prev = this.lastGate;
    this.lastGate = gate ?? "open";
    if (gate !== "locked" || prev === undefined || prev === "locked") return "none";
    return this.offer(vaultLockedCandidate(seq));
  }

  /** 缓存里没有设置、去拉的那几条（测试等它们弹完）。 */
  settled: Promise<unknown> = Promise.resolve();

  offer(c: NotifyCandidate): OfferResult {
    const d = this.deps;
    const cached = d.settings();
    if (cached) return this.offerWith(c, cached);
    if (!d.loadSettings) return this.offerWith(c, DEFAULT_SETTINGS.notify);
    const pending = d.loadSettings().then(
      (s) => this.offerWith(c, s),
      () => "none" as const,
    );
    this.settled = Promise.all([this.settled, pending]);
    return "deferred";
  }

  private offerWith(c: NotifyCandidate, settings: NotifySettings): NotifyAction {
    const d = this.deps;
    const action = decide(c.category, settings, { focused: d.focused(), otherFocused: d.otherFocused(), permission: d.permission() });
    if (action === "none") return "none";
    // 系统通知只由负责的标签页弹；页内提示只有有焦点的那个标签页会走到这里。两种都按编号全局去重。
    if (action === "system" && !d.isLeader()) return "none";
    if (!markSeen(d.storage, this.memory, c.tag)) return "none";
    const shown = shownOf(c, settings, (id) => d.dotName(id));
    if (action === "system") d.showSystem(shown, () => d.open(shown.href));
    else d.toast(shown);
    return action;
  }
}
