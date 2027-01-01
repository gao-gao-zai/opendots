// SPDX-License-Identifier: GPL-3.0-or-later
// 全局只开一个 EventSource（m1-spec 7.3）。
// 'event' 帧按序号去重后交给缓存更新；'resync' 让全部查询重新拉取；'output' 交给输出缓存；
// 'synchronized' 之后就是实时的。浏览器自己会带 Last-Event-ID 重连；它放弃了（比如 401、服务没起来），
// 这里先确认登录状态，再按退避时间用 after=<最后序号> 重新连接。时钟由调用方注入，测试里不用真实时间。
import type { DotOutputFrame, DotOutputUpdate, StoredEvent } from "@opendots/contracts";
import { createStore } from "../lib/store.ts";
import type { Store } from "../lib/store.ts";
import type { OutputFrame } from "./outputStore.ts";

/** EventSource 里用到的那一部分，测试时换成假的。 */
export interface EventSourceLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (ev: MessageEvent) => void): void;
  close(): void;
}

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type StreamState = "connecting" | "replaying" | "live" | "reconnecting" | "closed";

export interface StreamStatus {
  state: StreamState;
  lastSequence: number | null;
}

export interface LiveEventsOptions {
  /** 不带查询参数的地址，比如 /api/v1/events。 */
  url: string;
  createSource: (url: string) => EventSourceLike;
  scheduler: Scheduler;
  onEvent: (event: StoredEvent) => void;
  onOutput: (frame: OutputFrame) => void;
  onExperienceChanged?: () => void;
  onDotOutput?: (update: DotOutputUpdate) => void;
  /** 服务端要补发的太多，改发 resync：客户端重新拉读模型。 */
  onResync: (sequence: number) => void;
  /** 第一次 synchronized：在这之前发出的读请求可能漏掉了订阅前的事件，调用方重新拉一遍。 */
  onFirstSync?: () => void;
  /** 浏览器放弃重连后先问一下：false 表示没登录（401），不再重连。 */
  checkAuth?: () => Promise<boolean>;
  backoffMs?: readonly number[];
  initialAfter?: number | null;
}

const CLOSED = 2;
const DEFAULT_BACKOFF = [1000, 2000, 5000, 10_000, 30_000];

function parseJson(data: unknown): unknown {
  if (typeof data !== "string") return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

function sequenceOf(data: unknown): number | null {
  const s = (data as { sequence?: unknown } | null)?.sequence;
  return typeof s === "number" && Number.isFinite(s) ? s : null;
}

function isDotOutputFrame(value: unknown): value is DotOutputFrame {
  if (!value || typeof value !== "object") return false;
  const f = value as Partial<DotOutputFrame>;
  return typeof f.dotId === "string" && typeof f.sessionId === "string" && typeof f.streamId === "string" && typeof f.text === "string"
    && (f.status === "streaming" || f.status === "complete" || f.status === "discarded")
    && (f.ordinal === null || (typeof f.ordinal === "number" && Number.isSafeInteger(f.ordinal) && f.ordinal >= 0));
}

export class LiveEvents {
  readonly status: Store<StreamStatus>;
  private readonly opts: LiveEventsOptions;
  private source: EventSourceLike | null = null;
  private lastSeq: number | null;
  private synced = false;
  private attempts = 0;
  private timer: unknown = null;
  private running = false;

  constructor(opts: LiveEventsOptions) {
    this.opts = opts;
    this.lastSeq = opts.initialAfter ?? null;
    this.status = createStore<StreamStatus>({ state: "closed", lastSequence: this.lastSeq });
  }

  get lastSequence(): number | null {
    return this.lastSeq;
  }

  /** 事件流已经实时，且这个序号已经到过：命令的结果已经在缓存里了。 */
  hasSeen(sequence: number): boolean {
    return this.status.get().state === "live" && this.lastSeq !== null && this.lastSeq >= sequence;
  }

  isLive(): boolean {
    return this.status.get().state === "live";
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) this.opts.scheduler.clearTimeout(this.timer);
    this.timer = null;
    this.source?.close();
    this.source = null;
    this.setState("closed");
  }

  private setState(state: StreamState): void {
    const cur = this.status.get();
    if (cur.state === state && cur.lastSequence === this.lastSeq) return;
    this.status.set({ state, lastSequence: this.lastSeq });
  }

  private connect(): void {
    const url = this.lastSeq === null ? this.opts.url : `${this.opts.url}?after=${this.lastSeq}`;
    const src = this.opts.createSource(url);
    this.source = src;
    this.setState(this.attempts > 0 ? "reconnecting" : "connecting");
    const mine = (fn: (ev: MessageEvent) => void) => (ev: MessageEvent) => {
      if (this.source === src) fn(ev);
    };
    src.addEventListener("open", mine(() => this.setState("replaying")));
    src.addEventListener("event", mine((ev) => this.handleEvent(ev)));
    src.addEventListener("output", mine((ev) => this.handleOutput(ev)));
    src.addEventListener("experience-changed", mine(() => this.opts.onExperienceChanged?.()));
    src.addEventListener("dot-output", mine((ev) => this.handleDotOutput(ev)));
    src.addEventListener("resync", mine((ev) => this.handleResync(ev)));
    src.addEventListener("synchronized", mine((ev) => this.handleSynchronized(ev)));
    src.addEventListener("error", mine(() => this.handleError(src)));
  }

  private handleEvent(ev: MessageEvent): void {
    const data = parseJson(ev.data) as StoredEvent | null;
    if (!data || typeof data !== "object" || !data.body) return;
    const seq = sequenceOf(data) ?? (ev.lastEventId ? Number(ev.lastEventId) : null);
    if (seq === null || !Number.isFinite(seq)) return;
    if (this.lastSeq !== null && seq <= this.lastSeq) return;
    this.lastSeq = seq;
    this.opts.onEvent(data);
    this.setState(this.status.get().state);
  }

  private handleOutput(ev: MessageEvent): void {
    const data = parseJson(ev.data) as OutputFrame | null;
    if (!data || typeof data.itemId !== "string" || typeof data.chunk !== "string") return;
    this.opts.onOutput(data);
  }

  private handleDotOutput(ev: MessageEvent): void {
    const data = parseJson(ev.data) as Partial<DotOutputUpdate> | null;
    if (!data || typeof data !== "object") return;
    if (data.type === "snapshot" && Array.isArray(data.items) && data.items.every(isDotOutputFrame)) {
      this.opts.onDotOutput?.({ type: "snapshot", items: data.items });
    } else if (data.type === "update" && isDotOutputFrame(data.item)) {
      this.opts.onDotOutput?.({ type: "update", item: data.item });
    }
  }

  private handleResync(ev: MessageEvent): void {
    const seq = sequenceOf(parseJson(ev.data));
    if (seq === null) return;
    this.lastSeq = seq;
    this.opts.onResync(seq);
    this.setState(this.status.get().state);
  }

  private handleSynchronized(ev: MessageEvent): void {
    const seq = sequenceOf(parseJson(ev.data));
    if (seq !== null && (this.lastSeq === null || seq > this.lastSeq)) this.lastSeq = seq;
    this.attempts = 0;
    this.setState("live");
    if (!this.synced) {
      this.synced = true;
      this.opts.onFirstSync?.();
    } else this.opts.onExperienceChanged?.();
  }

  private handleError(src: EventSourceLike): void {
    if (src.readyState !== CLOSED) {
      // 浏览器正在自己重连（会带上 Last-Event-ID）。
      this.setState("reconnecting");
      return;
    }
    src.close();
    this.source = null;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.running) return;
    const backoff = this.opts.backoffMs ?? DEFAULT_BACKOFF;
    const delay = backoff[Math.min(this.attempts, backoff.length - 1)] ?? 30_000;
    this.attempts++;
    this.setState("reconnecting");
    this.timer = this.opts.scheduler.setTimeout(() => {
      this.timer = null;
      void this.reconnect();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    if (!this.running) return;
    if (this.opts.checkAuth) {
      let ok = true;
      try {
        ok = await this.opts.checkAuth();
      } catch {
        ok = true; // 连不上服务：照常退避重连
      }
      if (!ok) {
        this.stop();
        return;
      }
      if (!this.running) return;
    }
    this.connect();
  }
}
