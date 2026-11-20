// SPDX-License-Identifier: GPL-3.0-or-later
// 服务状态怎么让托盘知道（m6-spec 4.8）：state 的各个字段怎么算（controlPhase、readControlState），什么时候发（StateReporter）。
//
// phase 不直接用关口（gate()）：关口在启动阶段没有挡着的原因时、quiesce() 以后、stop() 以后一律是 maintenance，
// 当成"搬家中"的话每次开机、关闭托盘都会显示"正在搬数据目录"。照第 4.8 节的对照表，由 GateController.phase()、
// 挡着的原因、搬家标记（app.moving()）、关闭标记（main.ts）推出来。
//
// 什么时候发：字段变了才发；pending、runningAgents、paused 这些合并 500 毫秒内的变化（节流：离上一次发不到 500 毫秒的，
// 到 500 毫秒时发最新的）；phase 变了马上发（托盘的图标、菜单跟着阶段走，同进程重启时的 starting 往往不到 500 毫秒，
// 合并掉的话托盘看不到 moving → starting → open）。触发：总线的事件、关口变了、main.ts 的生命周期（建好、启动、开始关闭），
// 再加每秒一次的兜底（关口的订阅只在 gate() 变了时调，starting → quiesced 都是 maintenance，HTTP 起来也没有通知）。
// 定时器可以注入，测试不真的等。
import type { ControlPhase, ControlState } from "@opendots/contracts";
import type { OpenDots } from "../app.ts";
import type { GatePhase } from "../runtime/gate.ts";

/** 推 phase 用到的服务的样子；还没建服务时为 null。 */
export interface PhaseInput {
  service: {
    /** GateController.phase()。 */
    gatePhase: GatePhase;
    /** 挡着第 6 步的原因（GateController.isHeld）。 */
    confirmMove: boolean;
    locked: boolean;
    /** HTTP 起来了没有（app.http 不为 null）。 */
    httpUp: boolean;
  } | null;
  /** 搬家标记（app.moving()）。 */
  moving: boolean;
  /** 关闭标记：收到 shutdown、stdin 读到结束、收到信号、服务自己要退出以后设。 */
  closing: boolean;
}

/**
 * 第 4.8 节的对照表：
 * | GateController.phase() | 挡着的原因 | 标记 | state.phase |
 * | 还没建服务、HTTP 没起 | — | — | starting |
 * | starting | 没有 | — | starting |
 * | starting | confirm_move | — | confirm_move |
 * | starting | locked（没有 confirm_move） | — | locked |
 * | open | — | — | open |
 * | quiesced、stopped | — | 有搬家标记，没有关闭标记 | moving |
 * | quiesced、stopped | — | 其余 | stopping |
 * "HTTP 没起"只在 starting 阶段有意义（stop() 以后 HTTP 也关了，那时按最后两行）。
 */
export function controlPhase(input: PhaseInput): ControlPhase {
  const s = input.service;
  if (!s) return "starting";
  switch (s.gatePhase) {
    case "starting":
      if (!s.httpUp) return "starting";
      if (s.confirmMove) return "confirm_move";
      if (s.locked) return "locked";
      return "starting";
    case "open":
      return "open";
    case "quiesced":
    case "stopped":
      return input.moving && !input.closing ? "moving" : "stopping";
  }
}

/** 正在跑的 Agent 的状态：和 GET /system 的 runningAgents 同一个口径（app.ts 的 systemInfo）。 */
export const RUNNING_AGENT_STATUSES = ["starting", "running", "waiting", "finishing", "stopping"] as const;

/** readControlState 用到的那部分服务。 */
export type StateSource = Pick<OpenDots, "gateControl" | "http" | "paths" | "moving" | "store">;

/** 读库得到的那几项（库关了以后读不到，沿用上一次的）。 */
type StoreFields = Pick<ControlState, "paused" | "pending" | "runningAgents">;

/**
 * 按现在的服务算 state。库已经关了（stop() 以后、下一轮建好之前）时 pending、runningAgents、paused 沿用 previous 的。
 * pending 的口径同网页侧栏：状态是 pending 的请求（Sidebar.tsx 的 useRequests("pending")）。
 */
export function readControlState(o: { app: StateSource | null; closing: boolean; version: string; previous: ControlState | null }): ControlState {
  const app = o.app;
  const phase = controlPhase({
    service: app
      ? { gatePhase: app.gateControl.phase(), confirmMove: app.gateControl.isHeld("confirm_move"), locked: app.gateControl.isHeld("locked"), httpUp: app.http !== null }
      : null,
    moving: app?.moving() ?? false,
    closing: o.closing,
  });
  let fields: StoreFields = { paused: o.previous?.paused ?? null, pending: o.previous?.pending ?? 0, runningAgents: o.previous?.runningAgents ?? 0 };
  if (app) {
    try {
      fields = {
        paused: app.store.platformState("paused"),
        pending: app.store.find("requests", { status: "pending" }).length,
        runningAgents: app.store.find("agents", { status: [...RUNNING_AGENT_STATUSES] }).length,
      };
    } catch {
      // 库关了：沿用上一次的
    }
  }
  return {
    phase,
    ...fields,
    url: app?.http ? `http://127.0.0.1:${app.http.port}/` : null,
    dataDir: app?.paths.dataDir ?? o.previous?.dataDir ?? null,
    version: o.version,
  };
}

export function sameState(a: ControlState, b: ControlState): boolean {
  return (
    a.phase === b.phase &&
    a.url === b.url &&
    a.pending === b.pending &&
    a.runningAgents === b.runningAgents &&
    a.dataDir === b.dataDir &&
    a.version === b.version &&
    JSON.stringify(a.paused) === JSON.stringify(b.paused)
  );
}

/** 可以注入的时钟和定时器（测试用假的，不真的等）。 */
export interface ReporterTimers {
  /** 单调时钟（毫秒）：只用来算离上一次发过了多久，不能用墙上时钟（往回调会让合并的定时器排到很久以后）。 */
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTimers: ReporterTimers = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface StateReporterOptions {
  read(previous: ControlState | null): ControlState;
  send(state: ControlState): void;
  timers?: ReporterTimers;
  /** 合并多久内的变化（毫秒），默认 500。 */
  windowMs?: number;
  /** 兜底多久看一次（毫秒），默认 1000；0 表示不兜底。 */
  pollMs?: number;
}

/**
 * 什么时候发 state。arm() 之前什么都不发：已知的启动失败都在第一轮启动完成之前，那时 stdout 上 hello 之后只能有 fatal
 * （第 11.4 节场景 166）；托盘在收到第一条 state 之前按 starting 显示。arm() 时马上发一次。
 */
export class StateReporter {
  private readonly o: StateReporterOptions;
  private readonly timers: ReporterTimers;
  private readonly windowMs: number;
  private readonly pollMs: number;
  private armed = false;
  private stopped = false;
  private lastSent: ControlState | null = null;
  private lastSentAt = 0;
  private trailing: unknown = null;
  private poll: unknown = null;

  constructor(o: StateReporterOptions) {
    this.o = o;
    this.timers = o.timers ?? realTimers;
    this.windowMs = o.windowMs ?? 500;
    this.pollMs = o.pollMs ?? 1000;
  }

  /** 开始发（第一轮服务启动以后）。重复调用只算一次。 */
  arm(): void {
    if (this.armed || this.stopped) return;
    this.armed = true;
    this.schedulePoll();
    this.poke();
  }

  get isArmed(): boolean {
    return this.armed;
  }

  /** 最后一次发出去的。 */
  last(): ControlState | null {
    return this.lastSent;
  }

  /** 可能有字段变了：算一次，变了就发（phase 变了马上发，别的按 500 毫秒合并）。 */
  poke(): void {
    if (!this.armed || this.stopped) return;
    const s = this.read();
    if (!s) return;
    const prev = this.lastSent;
    if (prev && sameState(s, prev)) return;
    const now = this.timers.now();
    if (!prev || s.phase !== prev.phase || now - this.lastSentAt >= this.windowMs) {
      this.emit(s, now);
      return;
    }
    if (this.trailing !== null) return;
    // 夹在 [0, windowMs]：就算注入的时钟往回跳了，等着的那一份也不会拖过一个合并窗口
    const delay = Math.min(this.windowMs, Math.max(0, this.lastSentAt + this.windowMs - now));
    this.trailing = this.timers.setTimeout(() => {
      this.trailing = null;
      if (this.stopped) return;
      const latest = this.read();
      if (latest && (!this.lastSent || !sameState(latest, this.lastSent))) this.emit(latest, this.timers.now());
    }, delay);
  }

  /** 不再发（发 fatal、bye 之前）：停掉定时器。 */
  stop(): void {
    this.stopped = true;
    if (this.trailing !== null) this.timers.clearTimeout(this.trailing);
    if (this.poll !== null) this.timers.clearTimeout(this.poll);
    this.trailing = null;
    this.poll = null;
  }

  private read(): ControlState | null {
    try {
      return this.o.read(this.lastSent);
    } catch {
      return null;
    }
  }

  private emit(s: ControlState, now: number): void {
    if (this.trailing !== null) {
      this.timers.clearTimeout(this.trailing);
      this.trailing = null;
    }
    this.lastSent = s;
    this.lastSentAt = now;
    this.o.send(s);
  }

  private schedulePoll(): void {
    if (this.pollMs <= 0 || this.stopped) return;
    this.poll = this.timers.setTimeout(() => {
      this.poll = null;
      this.poke();
      this.schedulePoll();
    }, this.pollMs);
  }
}

/** 订阅一轮服务里会让 state 变的东西（关口、总线的事件），返回取消订阅的函数。 */
export function watchService(app: { gateControl: { subscribe(fn: () => void): () => void }; bus: { subscribe(fn: () => void): () => void } }, poke: () => void): () => void {
  const offs = [app.gateControl.subscribe(poke), app.bus.subscribe(poke)];
  return () => {
    for (const off of offs) off();
  };
}
