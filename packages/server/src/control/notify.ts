// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘的系统通知（m6-spec 5.8，第 14 节第 7 题）：不开网页也能收到。判断都在服务这边，托盘只显示 notify 的气泡。
//
// - 分类：和网页同一份（contracts 的 notifyCandidateOf、notifyShownOf），开关照旧用 settings.notify（不变量 11）。
// - 什么时候发：事件提交以后（总线的订阅，不是回放）、分类开着、而且此刻没有任何网页会话的事件流连着
//   （http/sse.ts 的 StreamCounter 按认证方式数，外部程序的流不算）。网页开着时由网页弹，这里不弹，不会弹两次。
//   连着但标签页被浏览器休眠了的情况分不出来，这时两边都可能不弹（照实写）。
// - 只弹"新出现的"：一轮服务挂上来（attach）时库里已经在等的请求、未读的通知、定时任务的投递都算已经知道的（和网页的 known 一样：
//   重启以后不会把老的再弹一遍）；弹过的（或者网页开着时本该由网页弹的）按编号记下，不再弹。
// - 内容：标题"种类 · Dot 名"，正文一行 ≤120 字；开了"只显示种类"时正文是 null。点气泡时托盘发 open {notifyId}，
//   服务按 hrefOf(id) 在 open.url 里带上对应页面的路径（网页的 hash 路由）。
// - 托盘同一时刻只显示一条，新的顶掉旧的：10 秒内最多发 1 条，多出来的到 10 秒时一起发；只多了一条就照常发它，
//   多了几条就合成一条"还有 N 条，打开 OpenDots 查看"（点了去收件箱）。
// - 锁定时（口令模式开机后）只发一条"OpenDots 已锁定：点这里解锁"（第 6.6 节），事件一律不转；解锁（state 变成 open）以后
//   再锁定才会再发。它归"密钥库"分类（设置页的说明里就有"锁定中等你解锁"），分类关了就不发。
//   进入 locked 以后先等 15 秒的宽限（盖住 EventSource 的重连）：到点时还是 locked、而且这段时间里没有网页会话的事件流连上过
//   （StreamCounter 的 opened 只增不减，进入 locked 时记下、到点时比一下），才发。服务重启时标签页一直开着的，网页重连上来
//   自己会显示"密钥库已锁定"，托盘就不再弹一次（审查 N1）。
// - 配对完成后发一条"刚有一个浏览器完成了配对"（第 5.6 节第 5 点），点了去网页的会话列表；这是安全提醒，不看分类开关和网页开没开。
// - 窗口开着时配对申请被限频、窗口作废了（control/pairing.ts）：发一条"可能有程序在冒充"，同样不看分类开关和网页开没开。
// 系统的这几条不合并，发出去也算进"10 秒内 1 条"。
// 攒着的到点时网页连上来了：攒着的不发了（网页那边自己弹，审查 N3）。
import { NOTIFY_LINKS, notifyCandidateOf, notifyOneLine, notifyShownOf, type Gate, type StoredEvent } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import type { ControlLog } from "./channel.ts";

/** 10 秒内最多发 1 条。 */
export const NOTIFY_INTERVAL_MS = 10_000;
/** 进入 locked 以后等多久再发"已锁定"（盖住网页 EventSource 的重连）。 */
export const LOCKED_GRACE_MS = 15_000;
/** 记多少个弹过的编号（多了从最早的忘）。 */
export const NOTIFY_SEEN_MAX = 2000;
/** 记多少条气泡的去向（点气泡时用；多了从最早的忘，忘了的点开是首页）。 */
export const NOTIFY_HREF_MAX = 100;

/** 网页的会话列表（m5-spec 5.11：令牌页底下，能吊销）。 */
export const SESSIONS_HREF = "#/settings/tokens";

/** 托盘气泡的几句固定的话。 */
export const TRAY_NOTIFY_TEXT = {
  lockedTitle: "OpenDots 已锁定",
  lockedBody: "点这里解锁",
  pairedTitle: "刚有一个浏览器完成了配对",
  pairedBody: "点这里查看已配对的浏览器；不是你配的，在那里吊销它。",
  rateLimitedTitle: "配对窗口已作废",
  rateLimitedBody: "配对申请失败的次数太多，可能有程序在冒充。请过一分钟再从托盘重新配对。",
  moreTitle: "OpenDots",
  more: (n: number) => `还有 ${n} 条，打开 OpenDots 查看`,
} as const;

/** 一轮服务里通知要用的那部分（OpenDots 满足它）。 */
export interface NotifyRound {
  bus: { subscribe(fn: (e: StoredEvent) => void): () => void };
  store: Pick<StateView, "settings" | "get" | "find">;
  gate(): Gate;
}

export interface NotifyTimers {
  /** 单调时钟（毫秒）：只用来算离上一次发过了多久。 */
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realNotifyTimers: NotifyTimers = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** 发给托盘的一条（notify 的内容）。 */
export interface TrayNotice {
  id: string;
  title: string;
  body: string | null;
}

export interface TrayNotifierOptions {
  send(n: TrayNotice): void;
  /** 此刻在线的网页会话的事件流条数。 */
  webStreams(): number;
  /** 到现在一共连上过几条网页会话的事件流（只增不减）：进入 locked 以后的宽限里有没有网页连上来。 */
  webOpened(): number;
  log: Pick<ControlLog, "info" | "warn">;
  timers?: NotifyTimers;
  intervalMs?: number;
  lockedGraceMs?: number;
  /** 气泡编号（测试注入）。 */
  newId?: () => string;
}

interface Pending {
  title: string;
  body: string | null;
  href: string;
}

export class TrayNotifier {
  private readonly o: TrayNotifierOptions;
  private readonly timers: NotifyTimers;
  private readonly intervalMs: number;
  private round: NotifyRound | null = null;
  private readonly seen = new Set<string>();
  private readonly hrefs = new Map<string, string>();
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private held: Pending[] = [];
  private timer: unknown = null;
  /** 最近一次报的阶段。 */
  private phase: string | null = null;
  /** 这次锁定已经有了结果（发了、网页连上来了不用发、分类关着）：变成 open 以后才清掉。 */
  private lockedDone = false;
  /** 宽限的定时器。 */
  private lockedTimer: unknown = null;
  private counter = 0;
  private readonly lockedGraceMs: number;

  constructor(o: TrayNotifierOptions) {
    this.o = o;
    this.timers = o.timers ?? realNotifyTimers;
    this.intervalMs = o.intervalMs ?? NOTIFY_INTERVAL_MS;
    this.lockedGraceMs = o.lockedGraceMs ?? LOCKED_GRACE_MS;
  }

  /**
   * 挂上一轮服务（main.ts 每建好一轮调一次）：库里已经在等的、未读的记成已经知道的，然后订阅总线。
   * 返回取消订阅的函数（换下一轮时调）。上一轮还挂着的先摘掉。
   */
  attach(round: NotifyRound): () => void {
    this.round = round;
    try {
      for (const r of round.store.find("requests", { status: "pending" })) this.remember(r.id);
      for (const n of round.store.find("notifications", { status: "unread" })) this.remember(n.id);
      for (const d of round.store.find("deliveries", { status: ["pending", "held"] })) if (d.kind === "scheduled_task") this.remember(d.id);
    } catch (e) {
      this.o.log.warn("托盘通知：读不到已有的待处理请求和未读通知", { error: e instanceof Error ? e.message : String(e) });
    }
    const off = round.bus.subscribe((e) => {
      if (this.round !== round) return;
      try {
        this.onEvent(round, e);
      } catch (err) {
        this.o.log.warn("托盘通知：处理事件出错", { error: err instanceof Error ? err.message : String(err) });
      }
    });
    return () => {
      off();
      if (this.round === round) this.round = null;
    };
  }

  /** 这一条气泡点了去哪（网页的 hash 路由，比如 #/inbox）；不认识的、首页为 null。 */
  hrefOf(id: string): string | null {
    const h = this.hrefs.get(id);
    return h ? h : null;
  }

  /**
   * state 的阶段（main.ts 每发一次 state 调一次）：进入 locked 以后等 15 秒的宽限，到点时还是 locked、宽限里没有网页会话的
   * 事件流连上过，发一条"已锁定"（这次锁定只发一次），变成 open 以后才会再发。宽限没到就变成别的阶段（解锁中、关闭），不发；
   * 之后又回到 locked（没经过 open）重新等。vaultEnabled 是"密钥库"分类开没开（到点时看）。
   */
  notePhase(phase: string, vaultEnabled: () => boolean): void {
    this.phase = phase;
    if (phase !== "locked") {
      this.clearLockedTimer();
      if (phase === "open") this.lockedDone = false;
      return;
    }
    if (this.lockedDone || this.lockedTimer !== null) return;
    const opened = this.o.webOpened();
    this.lockedTimer = this.timers.setTimeout(() => {
      this.lockedTimer = null;
      if (this.phase !== "locked" || this.lockedDone) return;
      this.lockedDone = true;
      // 宽限里网页连上来过（或者一直开着）：网页自己显示"密钥库已锁定"
      if (this.o.webOpened() !== opened || this.o.webStreams() > 0) return;
      if (!vaultEnabled()) return;
      this.sendNow({ title: TRAY_NOTIFY_TEXT.lockedTitle, body: TRAY_NOTIFY_TEXT.lockedBody, href: "" });
    }, this.lockedGraceMs);
  }

  /** 配对完成（第 5.6 节第 5 点）：马上发，点了去会话列表。 */
  paired(): void {
    this.sendNow({ title: TRAY_NOTIFY_TEXT.pairedTitle, body: TRAY_NOTIFY_TEXT.pairedBody, href: SESSIONS_HREF });
  }

  /** 窗口开着时配对申请被限频、窗口作废了（审查 P2）：马上发，点了去会话列表（看看有没有不认识的浏览器）。 */
  pairingRateLimited(): void {
    this.sendNow({ title: TRAY_NOTIFY_TEXT.rateLimitedTitle, body: TRAY_NOTIFY_TEXT.rateLimitedBody, href: SESSIONS_HREF });
  }

  /**
   * 登录时自启的提示（E 块，control/autostart-flow.ts）：自启改了指向（第 6.5 节"网页和托盘提示一次"）、托盘菜单或安装时的选择没改成。
   * 和配对的那两条一样马上发，不看分类开关和网页开没开：是你在托盘上点的结果，或者网页那边只进收件箱、不弹。正文去掉控制字符、截成一行。
   */
  notice(title: string, body: string, href: string): void {
    this.sendNow({ title, body: notifyOneLine(body), href });
  }

  /** 收尾：停定时器（攒着的、"已锁定"的宽限），攒着的不发了。 */
  stop(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.held = [];
    this.clearLockedTimer();
  }

  private clearLockedTimer(): void {
    if (this.lockedTimer !== null) this.timers.clearTimeout(this.lockedTimer);
    this.lockedTimer = null;
  }

  private onEvent(round: NotifyRound, e: StoredEvent): void {
    const store = round.store;
    const c = notifyCandidateOf(e, (id) => store.get("agents", id)?.title ?? null, NOTIFY_LINKS);
    if (!c || this.seen.has(c.tag)) return;
    // 锁定时只发"已锁定"那一条
    if (round.gate() === "locked") return;
    const settings = store.settings().notify;
    if (!settings[c.category]) return;
    // 记下：网页开着时这一条归网页弹，网页关了以后它再更新也不补弹
    this.remember(c.tag);
    if (this.o.webStreams() > 0) return;
    const shown = notifyShownOf(c, settings, (id) => store.get("dots", id)?.name ?? null);
    this.offer({ title: shown.title, body: shown.body === "" ? null : shown.body, href: shown.href });
  }

  /** 事件的气泡：离上一条不到 10 秒的攒着，到 10 秒时一起发。 */
  private offer(p: Pending): void {
    const now = this.timers.now();
    if (this.held.length === 0 && this.timer === null && now - this.lastSentAt >= this.intervalMs) {
      this.sendNow(p);
      return;
    }
    this.held.push(p);
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null) return;
    const wait = Math.min(this.intervalMs, Math.max(0, this.lastSentAt + this.intervalMs - this.timers.now()));
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  private flush(): void {
    if (this.held.length === 0) return;
    // 中间发过系统的那两条：再等满 10 秒
    if (this.timers.now() - this.lastSentAt < this.intervalMs) {
      this.schedule();
      return;
    }
    const held = this.held;
    this.held = [];
    // 攒着的时候网页连上来了：归网页弹，这里不发（审查 N3）
    if (this.o.webStreams() > 0) return;
    if (held.length === 1) this.sendNow(held[0]!);
    else this.sendNow({ title: TRAY_NOTIFY_TEXT.moreTitle, body: TRAY_NOTIFY_TEXT.more(held.length), href: NOTIFY_LINKS.inbox() });
  }

  private sendNow(p: Pending): void {
    this.lastSentAt = this.timers.now();
    const id = this.o.newId?.() ?? `ntf-${++this.counter}`;
    this.hrefs.set(id, p.href);
    while (this.hrefs.size > NOTIFY_HREF_MAX) this.hrefs.delete(this.hrefs.keys().next().value!);
    this.o.send({ id, title: p.title, body: p.body });
  }

  private remember(tag: string): void {
    if (this.seen.has(tag)) return;
    this.seen.add(tag);
    while (this.seen.size > NOTIFY_SEEN_MAX) this.seen.delete(this.seen.keys().next().value!);
  }
}
