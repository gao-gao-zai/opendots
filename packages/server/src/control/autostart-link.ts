// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启的转发（m6-spec 6.2、6.3、10.1）：网页的 GET/POST /api/v1/autostart 经控制通道问托盘、请托盘改注册表。
// 服务发 autostart.query {id}，托盘回 autostart.facts {id, runValue, approved, selfCommand, targetExists}；
// 服务发 autostart.apply {id, action}，托盘回 autostart.done {id, ok, error}。id 用来对上回答。
// 2 秒没回、没有托盘连着（控制通道断了、协议版本不一致、终端里跑），调用方一律当成 unsupported。
// 这里只管转发、超时、推状态、排队；事实 → 状态（autostartStatus）、能不能做这个动作在 server/src/runtime/autostart.ts（E 块），
// 托盘菜单、first-run.json、启动时的检查在 control/autostart-flow.ts（E 块）。
import { randomUUID } from "node:crypto";
import type { AutostartAction, AutostartStatus, ServiceMessage, TrayMessageOf } from "@opendots/contracts";
import type { ControlLog } from "./channel.ts";

/** 等托盘回答最多等多久（毫秒）。 */
export const AUTOSTART_TIMEOUT_MS = 2_000;

/** 托盘原样报的注册表事实（autostart.facts 去掉 t、id）。 */
export type AutostartFacts = Omit<TrayMessageOf<"autostart.facts">, "t" | "id">;
/** 托盘做完动作的结果（autostart.done 去掉 t、id）。 */
export type AutostartDone = Omit<TrayMessageOf<"autostart.done">, "t" | "id">;

/** 为什么问不到：没有托盘连着；托盘 2 秒内没回。 */
export type AutostartUnavailable = "no_tray" | "timeout";

export type AutostartReply<T> = { ok: true; value: T } | { ok: false; why: AutostartUnavailable };

export interface AutostartTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: AutostartTimers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface AutostartLinkOptions {
  send(msg: ServiceMessage): void;
  /** 托盘连着（控制通道没断、协议版本一致）。 */
  connected(): boolean;
  log: Pick<ControlLog, "info" | "warn">;
  timers?: AutostartTimers;
  timeoutMs?: number;
  newId?: () => string;
}

interface Waiting {
  kind: "facts" | "done";
  resolve(r: AutostartReply<AutostartFacts> | AutostartReply<AutostartDone>): void;
  timer: unknown;
}

export class AutostartLink {
  private readonly o: AutostartLinkOptions;
  private readonly timers: AutostartTimers;
  private readonly timeoutMs: number;
  private readonly waiting = new Map<string, Waiting>();
  private queue: Promise<void> = Promise.resolve();

  constructor(o: AutostartLinkOptions) {
    this.o = o;
    this.timers = o.timers ?? realTimers;
    this.timeoutMs = o.timeoutMs ?? AUTOSTART_TIMEOUT_MS;
  }

  /** 问托盘注册表里的事实。 */
  query(): Promise<AutostartReply<AutostartFacts>> {
    return this.ask("facts", (id) => ({ t: "autostart.query", id })) as Promise<AutostartReply<AutostartFacts>>;
  }

  /** 请托盘做一种注册表动作（四种固定动作之一，第 6.2 节）。 */
  apply(action: AutostartAction): Promise<AutostartReply<AutostartDone>> {
    return this.ask("done", (id) => ({ t: "autostart.apply", id, action })) as Promise<AutostartReply<AutostartDone>>;
  }

  /** 托盘回的 autostart.facts。 */
  onFacts(m: TrayMessageOf<"autostart.facts">): void {
    const { t: _t, id, ...facts } = m;
    this.settle(id, "facts", { ok: true, value: facts });
  }

  /** 托盘回的 autostart.done。 */
  onDone(m: TrayMessageOf<"autostart.done">): void {
    const { t: _t, id, ...done } = m;
    this.settle(id, "done", { ok: true, value: done });
  }

  /** 托盘没了：在等的一律当成没有托盘。 */
  closeAll(): void {
    for (const [id, w] of Array.from(this.waiting)) {
      this.waiting.delete(id);
      this.timers.clearTimeout(w.timer);
      w.resolve({ ok: false, why: "no_tray" });
    }
  }

  /**
   * 推 autostart.status（第 6.3 节，E 块）：服务每次算出状态后推给托盘，托盘只用它显示菜单上的勾；托盘收到这一代的第一条以后，
   * hello 不再带 firstRun。没有托盘连着时不发。
   */
  pushStatus(status: AutostartStatus): void {
    if (this.o.connected()) this.o.send({ t: "autostart.status", status });
  }

  /**
   * 一次只做一件自启的事（E 块）：网页的 GET、POST，托盘菜单的 autostart.set，first-run.json，启动时的检查排队一个一个来，
   * 不会两边同时问、同时改，各自看到的状态和做的动作对得上。每一步最多等 2 秒，排队不会卡死。fn 出错不影响后面的。
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private ask(kind: Waiting["kind"], msg: (id: string) => ServiceMessage): Promise<AutostartReply<AutostartFacts> | AutostartReply<AutostartDone>> {
    if (!this.o.connected()) return Promise.resolve({ ok: false, why: "no_tray" });
    const id = this.o.newId?.() ?? `as-${randomUUID()}`;
    return new Promise((resolve) => {
      const timer = this.timers.setTimeout(() => {
        if (!this.waiting.delete(id)) return;
        this.o.log.warn(kind === "facts" ? "自启：托盘 2 秒内没回 autostart.facts" : "自启：托盘 2 秒内没回 autostart.done", { id });
        resolve({ ok: false, why: "timeout" });
      }, this.timeoutMs);
      this.waiting.set(id, { kind, resolve, timer });
      this.o.send(msg(id));
    });
  }

  private settle(id: string, kind: Waiting["kind"], r: AutostartReply<AutostartFacts> | AutostartReply<AutostartDone>): void {
    const w = this.waiting.get(id);
    if (!w || w.kind !== kind) {
      this.o.log.warn("自启：托盘的回答对不上在等的问题（多半是超时以后才回），忽略", { id, kind });
      return;
    }
    this.waiting.delete(id);
    this.timers.clearTimeout(w.timer);
    w.resolve(r);
  }
}
