// SPDX-License-Identifier: GPL-3.0-or-later
import { managedRecord } from "@opendots/core";
// SSE 事件流（7.3，D-145）：先订阅实时事件并缓冲，再读最高序号，补发 after 之后的事件，
// 发 synchronized，冲掉缓冲（跳过已发过的序号），然后转实时。补发超过上限时改发 resync。
import type { StoredEvent } from "@opendots/contracts";
import type { EventFeed, OutputChunk, OutputFeed, ReadStore } from "../types.ts";
import type { DotOutputSource } from "../dot/output.ts";
import type { DotOutputFrame, DotOutputUpdate } from "@opendots/contracts";

export interface StreamFilter {
  kind: string;
  id: string;
}

/** 心跳用的定时器（测试注入）。 */
export interface Scheduler {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const realScheduler: Scheduler = {
  setInterval(fn, ms) {
    const h = setInterval(fn, ms);
    h.unref();
    return h;
  },
  clearInterval(h) {
    clearInterval(h as ReturnType<typeof setInterval>);
  },
};

export const HEARTBEAT_MS = 15_000;
export const RESYNC_THRESHOLD = 1000;
export const REPLAY_PAGE_SIZE = 500;
/** 客户端读得太慢、积压超过这么多帧就断开，让它带 Last-Event-ID 重连。 */
export const MAX_BACKLOG_FRAMES = 10_000;

export interface EventStreamOptions {
  feed: EventFeed;
  output: OutputFeed;
  dotOutput?: DotOutputSource;
  experiences?: { subscribe(listener: () => void): () => void };
  store: ReadStore;
  after: number;
  /** 为空表示不筛选。 */
  streams: StreamFilter[] | null;
  heartbeatMs?: number;
  scheduler?: Scheduler;
  pageSize?: number;
  resyncThreshold?: number;
  maxBacklogFrames?: number;
  /** 请求断开时触发（node-server 的 request.signal）。 */
  signal?: AbortSignal;
  onError?: (err: unknown) => void;
  /**
   * 流开起来时调一次，返回的函数在流关掉时调一次（m6-spec 5.8：按认证方式数在线的连接，StreamCounter.open）。
   * 开之前请求就已经断开了的不调。
   */
  track?: () => () => void;
}

/** 事件流是谁连的：网页会话（Cookie），还是外部程序（令牌、临时凭证）。 */
export type StreamAuth = "web" | "token";

/**
 * 在线的事件流按认证方式数（m6-spec 5.8）：此刻没有任何网页会话的事件流连着时，服务才把通知转给托盘的气泡
 * （网页开着时由网页弹，不弹两次，不变量 11）。外部程序的流不算网页。
 * 连着但标签页被浏览器休眠了的情况分不出来，照样算连着。
 */
export class StreamCounter {
  private readonly n: Record<StreamAuth, number> = { web: 0, token: 0 };
  private readonly total: Record<StreamAuth, number> = { web: 0, token: 0 };

  /** 一条流开起来了；返回的函数在它关掉时调（多调几次只算一次）。 */
  open(auth: StreamAuth): () => void {
    this.n[auth]++;
    this.total[auth]++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.n[auth]--;
    };
  }

  /** 此刻在线的条数。 */
  count(auth: StreamAuth): number {
    return this.n[auth];
  }

  /** 到现在一共开过的条数（只增不减；托盘的"已锁定"看宽限里有没有网页连上来过）。 */
  opened(auth: StreamAuth): number {
    return this.total[auth];
  }
}

/**
 * 一条事件流的附加规则（m5-spec 5.5）：令牌连的事件流不推 api_token.* 事件；令牌被吊销、过期时关掉。
 * 认证中间件（auth.ts）按请求的 signal 登记，openEventStream 按 opts.signal 取，事件流的处理函数不用改。
 */
export interface StreamPolicy {
  /** 返回 true 的事件不推（序号照样算处理过）。 */
  hide?: (type: string) => boolean;
  legacyOnly?: boolean;
  /** 触发时关掉这条流。 */
  close?: AbortSignal;
  /** 这条流关掉时调一次（释放连接表的登记）。 */
  onClose?: () => void;
}

const POLICIES = new WeakMap<AbortSignal, StreamPolicy>();

export function setStreamPolicy(signal: AbortSignal, policy: StreamPolicy): void {
  POLICIES.set(signal, policy);
}

/** 事件流里令牌的哈希一律去掉（m5-spec 5.1：读接口、事件流都不给），网页的流也一样。 */
export function streamSafeEvent(e: StoredEvent): StoredEvent {
  if (e.body.type !== "api_token.updated") return e;
  const { tokenHash: _drop, ...rest } = e.body.payload;
  return { ...e, body: { ...e.body, payload: rest } } as StoredEvent;
}

export interface SseMessage {
  event?: string;
  id?: number;
  data?: string;
}

/** 拼一帧。data 按行拆开，每行一个 data: 前缀。 */
export function formatSse(m: SseMessage): string {
  let s = "";
  if (m.id !== undefined) s += `id: ${m.id}\n`;
  if (m.event !== undefined) s += `event: ${m.event}\n`;
  if (m.data !== undefined) for (const line of m.data.split(/\r\n|\r|\n/)) s += `data: ${line}\n`;
  return `${s}\n`;
}

export const HEARTBEAT_FRAME = ": ping\n\n";

export function openEventStream(opts: EventStreamOptions): ReadableStream<Uint8Array> {
  const { feed, output, store, after, streams } = opts;
  const scheduler = opts.scheduler ?? realScheduler;
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const pageSize = opts.pageSize ?? REPLAY_PAGE_SIZE;
  const threshold = opts.resyncThreshold ?? RESYNC_THRESHOLD;
  const maxBacklog = opts.maxBacklogFrames ?? MAX_BACKLOG_FRAMES;
  const encoder = new TextEncoder();

  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let live = false;
  /** 已经处理到的序号（发出去的，或被筛选掉的）。 */
  let covered = after;
  const buffer: StoredEvent[] = [];
  const cleanups: (() => void)[] = [];
  const policy = opts.signal ? POLICIES.get(opts.signal) : undefined;
  if (policy?.onClose) cleanups.push(policy.onClose);

  const hasManagedCleanup = (e: StoredEvent) => {
    const pending = e.body.type === "machine.updated" && e.body.payload.pendingCleanup;
    return pending && Object.values(pending).some(ids => ids.some(id => managedRecord(store, store.get("processes", id))));
  };
  const wantsEvent = (e: StoredEvent): boolean =>
    !(e.body.type === "delivery.updated" && e.body.payload.managed) &&
    !(policy?.legacyOnly && (managedRecord(store, e.body.payload) || hasManagedCleanup(e))) && !policy?.hide?.(e.body.type) && (streams === null || streams.some((s) => s.kind === e.streamKind && s.id === e.streamId));
  const wantsOutput = (c: OutputChunk): boolean =>
    !(policy?.legacyOnly && managedRecord(store, c)) && (streams === null || streams.some((s) => s.kind === "agent" && s.id === c.agentId));
  const wantsDotOutput = (c: DotOutputFrame): boolean =>
    streams === null || streams.some((s) => s.kind === "dot" && s.id === c.dotId);

  function sendDotOutput(update: DotOutputUpdate): void {
    send(formatSse({ event: "dot-output", data: JSON.stringify(update) }));
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const f of cleanups.splice(0)) {
      try {
        f();
      } catch {
        // 清理失败不影响关闭
      }
    }
    buffer.length = 0;
    try {
      controller?.close();
    } catch {
      // 已经被取消
    }
  }

  function send(text: string): void {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(text));
    } catch {
      close();
      return;
    }
    const desired = controller.desiredSize;
    if (desired !== null && desired < -maxBacklog) close();
  }

  function sendEvent(e: StoredEvent): void {
    if (e.sequence <= covered) return;
    covered = e.sequence;
    if (wantsEvent(e)) send(formatSse({ id: e.sequence, event: "event", data: JSON.stringify(streamSafeEvent(e)) }));
  }

  function catchUp(): void {
    const last = store.lastSequence();
    if (last - after > threshold || after > last) {
      // 补发太多（或客户端的序号比库里还新）：让客户端重新拉读模型。带上 id，重连时从这里接着收。
      covered = last;
      send(formatSse({ id: last, event: "resync", data: JSON.stringify({ sequence: last }) }));
    } else {
      let cursor = after;
      let done = false;
      while (!closed && !done && cursor < last) {
        const page = store.eventsAfter(cursor, pageSize, streams ?? undefined);
        for (const e of page) {
          // 补发只到读到的最高序号为止，之后的从缓冲里来
          if (e.sequence > last) {
            done = true;
            break;
          }
          sendEvent(e);
          cursor = e.sequence;
        }
        if (page.length < pageSize) done = true;
      }
      if (closed) return;
      if (covered < last) covered = last;
      send(formatSse({ id: last, event: "synchronized", data: JSON.stringify({ sequence: last }) }));
    }
    for (const e of buffer.splice(0)) sendEvent(e);
    live = true;
  }

  return new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      // 先订阅、后读最高序号：两者之间提交的事件进缓冲，不会漏（7.3）
      cleanups.push(
        feed.subscribe((e) => {
          if (closed) return;
          if (live) sendEvent(e);
          else buffer.push(e);
        }),
      );
      // 不入库的增量（D-145）：不带 id，断线不补发；补发期间的直接丢掉
      cleanups.push(
        output.subscribeOutput((chunk) => {
          if (!live || closed || !wantsOutput(chunk)) return;
          send(formatSse({ event: "output", data: JSON.stringify(chunk) }));
        }),
      );
      // Non-replayable invalidation, owner web only. No id, body, scope or source in the event log.
      if (opts.experiences) cleanups.push(opts.experiences.subscribe(() => {
        send(formatSse({ event: "experience-changed", data: "{}" }));
      }));
      if (opts.dotOutput) cleanups.push(opts.dotOutput.subscribe((item) => {
        if (live && !closed && wantsDotOutput(item)) sendDotOutput({ type: "update", item });
      }));
      const timer = scheduler.setInterval(() => send(HEARTBEAT_FRAME), heartbeatMs);
      cleanups.push(() => scheduler.clearInterval(timer));
      for (const signal of [opts.signal, policy?.close]) {
        if (!signal) continue;
        if (signal.aborted) {
          close();
          return;
        }
        const onAbort = () => close();
        signal.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => signal.removeEventListener("abort", onAbort));
      }
      if (opts.track) cleanups.push(opts.track());
      try {
        catchUp();
        if (!closed && opts.dotOutput) sendDotOutput({ type: "snapshot", items: opts.dotOutput.snapshot().filter(wantsDotOutput) });
      } catch (err) {
        opts.onError?.(err);
        close();
      }
    },
    cancel() {
      close();
    },
  });
}

/** 解析 streams=kind:id,kind:id。没给返回 null（不筛选），格式不对返回 { error }。 */
export function parseStreams(raw: string | undefined, kinds: readonly string[]): StreamFilter[] | null | { error: string } {
  if (raw === undefined || raw.trim() === "") return null;
  const out: StreamFilter[] = [];
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (p === "") continue;
    const i = p.indexOf(":");
    const kind = i < 0 ? "" : p.slice(0, i);
    const id = i < 0 ? "" : p.slice(i + 1);
    if (!kinds.includes(kind) || id === "") return { error: `streams 里的 "${p}" 格式不对，应为 kind:id` };
    out.push({ kind, id });
  }
  return out.length > 0 ? out : null;
}

/**
 * 续传位置：Last-Event-ID 优先（EventSource 重连时网址里的 after 还是旧的），其次 ?after=，都没有就从 0 开始。
 * 返回 null 表示格式不对。
 */
export function parseAfter(lastEventId: string | undefined, afterQuery: string | undefined): number | null {
  const raw = lastEventId !== undefined && lastEventId.trim() !== "" ? lastEventId : afterQuery;
  if (raw === undefined || raw.trim() === "") return 0;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}
