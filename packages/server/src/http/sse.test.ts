// SPDX-License-Identifier: GPL-3.0-or-later
import type { EventBody, StoredEvent } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { WEB_STREAM_SWEEP_MS } from "./auth.ts";
import { DotOutputFeed } from "../dot/output.ts";
import { HEARTBEAT_MS, formatSse, openEventStream, parseAfter, parseStreams } from "./sse.ts";
import { FakeFeed, FakeReadStore, ManualScheduler, SseReader, makeHarness, type Harness, type ParsedFrame } from "./test-helpers.ts";

// 按流区分的几种事件（只用 eventStream 认的字段）
const agentEv = (agentId: string): EventBody => ({ type: "agent_turn.updated", payload: { id: `agt_${agentId}`, agentId } }) as unknown as EventBody;
const dotEv = (dotId: string): EventBody => ({ type: "dot.updated", payload: { id: dotId } }) as unknown as EventBody;
const sysEv = (): EventBody => ({ type: "timer.skipped", payload: { commandType: "x", objectId: "y", reason: "z" } });

/** 提交一条事件：入库并发布。 */
function commit(h: { store: FakeReadStore; feed: FakeFeed }, body: EventBody = sysEv()): StoredEvent {
  const e = h.store.append(body);
  h.feed.publish(e);
  return e;
}

async function open(h: Harness, query = "", headers: Record<string, string> = {}): Promise<{ res: Response; sse: SseReader }> {
  const res = await h.request("GET", `/api/v1/events${query}`, { headers });
  expect(res.status).toBe(200);
  if (!res.body) throw new Error("没有响应体");
  return { res, sse: new SseReader(res.body) };
}

const seqOf = (f: ParsedFrame) => (JSON.parse(f.data ?? "{}") as StoredEvent).sequence;

describe("GET /api/v1/events", () => {
  it("S5 invalidates owner experience without adding identifiers or replay events", async () => {
    const h = await makeHarness();
    const listeners = new Set<() => void>();
    const experiences = { subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    } };
    const reader = new SseReader(openEventStream({ feed: h.feed, output: h.feed, experiences,
      store: h.store, after: 0, streams: null, scheduler: h.scheduler }));
    expect((await reader.frames(1))[0]?.event).toBe("synchronized");
    for (const listener of listeners) listener();
    const [frame] = await reader.frames(1);
    expect(frame?.event).toBe("experience-changed");
    expect(frame?.data).toBe("{}");
    expect(frame?.id).toBeUndefined();
    await reader.cancel();
    expect(listeners.size).toBe(0);
  });
  it("Dot 输出按 Dot 筛选，刷新/重连取得当前完整快照，完成后快照不再含旧回答", async () => {
    const h = await makeHarness();
    const dotOutput = new DotOutputFeed({ redactText: (s) => s, secretValues: () => [] });
    const a = { dotId: "dot_a", sessionId: "dss_a", streamId: "s_a", text: "第一段" };
    dotOutput.update(a);
    dotOutput.update({ dotId: "dot_b", sessionId: "dss_b", streamId: "s_b", text: "别的 Dot" });
    const connect = () => new SseReader(openEventStream({ feed: h.feed, output: h.feed, dotOutput, store: h.store, after: 0, streams: [{ kind: "dot", id: "dot_a" }], scheduler: h.scheduler }));
    const first = connect();
    const frames = await first.frames(2);
    expect(frames[0]?.event).toBe("synchronized");
    expect(frames[1]?.event).toBe("dot-output");
    expect(JSON.parse(frames[1]?.data ?? "")).toEqual({ type: "snapshot", items: [{ ...a, status: "streaming", ordinal: null }] });
    dotOutput.update({ ...a, text: "第一段第二段" });
    const [update] = await first.frames(1);
    expect(JSON.parse(update?.data ?? "")).toMatchObject({ type: "update", item: { text: "第一段第二段" } });
    expect(update?.id).toBeUndefined();
    await first.cancel();
    const second = connect();
    const reconnected = await second.frames(2);
    expect(JSON.parse(reconnected[1]?.data ?? "")).toMatchObject({ type: "snapshot", items: [{ text: "第一段第二段" }] });
    dotOutput.complete("s_a", 3);
    const [done] = await second.frames(1);
    expect(JSON.parse(done?.data ?? "")).toMatchObject({ type: "update", item: { status: "complete", ordinal: 3 } });
    await second.cancel();
    const third = connect();
    expect(JSON.parse((await third.frames(2))[1]?.data ?? "")).toEqual({ type: "snapshot", items: [] });
    await third.cancel();
  });
  it("补发 after 之后的事件，发 synchronized，再接上实时事件", async () => {
    const h = await makeHarness();
    for (let i = 0; i < 5; i++) h.store.append(sysEv());
    const { res, sse } = await open(h, "?after=2");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-cache");
    const frames = await sse.frames(4);
    expect(frames.map((f) => [f.event, f.id])).toEqual([
      ["event", "3"],
      ["event", "4"],
      ["event", "5"],
      ["synchronized", "5"],
    ]);
    expect(JSON.parse(frames[0]?.data ?? "")).toEqual(h.store.stored[2]);
    expect(JSON.parse(frames[3]?.data ?? "")).toEqual({ sequence: 5 });
    commit(h);
    const [live] = await sse.frames(1);
    expect(live).toMatchObject({ event: "event", id: "6" });
    expect(seqOf(live as ParsedFrame)).toBe(6);
    // 已经发过的序号不再发
    h.feed.publish(h.store.stored[4] as StoredEvent);
    commit(h);
    expect((await sse.frames(1)).map((f) => f.id)).toEqual(["7"]);
    await sse.cancel();
  });

  it("Last-Event-ID 优先于网址里的 after（EventSource 重连）", async () => {
    const h = await makeHarness();
    for (let i = 0; i < 4; i++) h.store.append(sysEv());
    const { sse } = await open(h, "?after=1", { "Last-Event-ID": "3" });
    expect((await sse.frames(2)).map((f) => [f.event, f.id])).toEqual([
      ["event", "4"],
      ["synchronized", "4"],
    ]);
    await sse.cancel();
  });

  it("没有 after 从头补发；已经是最新时直接 synchronized", async () => {
    const h = await makeHarness();
    h.store.append(sysEv());
    const a = await open(h);
    expect((await a.sse.frames(2)).map((f) => [f.event, f.id])).toEqual([
      ["event", "1"],
      ["synchronized", "1"],
    ]);
    await a.sse.cancel();
    const b = await open(h, "?after=1");
    expect((await b.sse.frames(1)).map((f) => [f.event, f.data])).toEqual([["synchronized", '{"sequence":1}']]);
    await b.sse.cancel();
  });

  it("补发期间提交的事件先缓冲，synchronized 之后发出，不重复", async () => {
    const h = await makeHarness();
    for (let i = 0; i < 3; i++) h.store.append(sysEv());
    // 第一次读页时又提交了两条：它们会出现在这一页里，也会进缓冲
    h.store.onEventsAfter = () => {
      h.store.onEventsAfter = null;
      commit(h);
      commit(h);
    };
    const { sse } = await open(h, "?after=0");
    const frames = await sse.frames(6);
    expect(frames.map((f) => [f.event, f.id])).toEqual([
      ["event", "1"],
      ["event", "2"],
      ["event", "3"],
      ["synchronized", "3"],
      ["event", "4"],
      ["event", "5"],
    ]);
    commit(h);
    expect((await sse.frames(1)).map((f) => f.id)).toEqual(["6"]);
    await sse.cancel();
  });

  it("要补发的超过 1000 条时改发 resync，然后接着发实时事件", async () => {
    const h = await makeHarness();
    for (let i = 0; i < 1001; i++) h.store.append(sysEv());
    const { sse } = await open(h, "?after=0");
    const [first] = await sse.frames(1);
    expect(first).toMatchObject({ event: "resync", id: "1001" });
    expect(JSON.parse(first?.data ?? "")).toEqual({ sequence: 1001 });
    expect(h.store.eventsAfterCalls).toBe(0);
    commit(h);
    expect((await sse.frames(1)).map((f) => [f.event, f.id])).toEqual([["event", "1002"]]);
    await sse.cancel();
  });

  it("正好 1000 条照常补发", async () => {
    const h = await makeHarness();
    for (let i = 0; i < 1000; i++) h.store.append(sysEv());
    const { sse } = await open(h, "?after=0");
    const frames = await sse.frames(1001);
    expect(frames[999]).toMatchObject({ event: "event", id: "1000" });
    expect(frames[1000]).toMatchObject({ event: "synchronized", id: "1000" });
    // 分页读
    expect(h.store.eventsAfterCalls).toBe(2);
    await sse.cancel();
  });

  it("客户端的序号比库里还新时发 resync", async () => {
    const h = await makeHarness();
    h.store.append(sysEv());
    const { sse } = await open(h, "?after=50");
    expect((await sse.frames(1)).map((f) => [f.event, f.data])).toEqual([["resync", '{"sequence":1}']]);
    commit(h);
    expect((await sse.frames(1)).map((f) => f.id)).toEqual(["2"]);
    await sse.cancel();
  });

  it("streams 只发选中的流；输出增量只发选中的 Agent", async () => {
    const h = await makeHarness();
    h.store.append(agentEv("ag_1"));
    h.store.append(agentEv("ag_2"));
    h.store.append(dotEv("dot_1"));
    const { sse } = await open(h, "?after=0&streams=agent:ag_1,dot:dot_1");
    expect((await sse.frames(3)).map((f) => [f.event, f.id])).toEqual([
      ["event", "1"],
      ["event", "3"],
      ["synchronized", "3"],
    ]);
    commit(h, agentEv("ag_2"));
    commit(h, sysEv());
    h.feed.publishOutput({ agentId: "ag_2", itemId: "itm_x", chunk: "no", stream: "command_output" });
    h.feed.publishOutput({ agentId: "ag_1", itemId: "itm_1", chunk: "yes", stream: "command_output" });
    commit(h, agentEv("ag_1"));
    const frames = await sse.frames(2);
    expect(frames[0]).toEqual({
      event: "output",
      data: JSON.stringify({ agentId: "ag_1", itemId: "itm_1", chunk: "yes", stream: "command_output" }),
    });
    expect(frames[0]?.id).toBeUndefined();
    expect(frames[1]).toMatchObject({ event: "event", id: "6" });
    await sse.cancel();
  });

  it("不筛选时所有输出增量都发，不带 id", async () => {
    const h = await makeHarness();
    const { sse } = await open(h);
    await sse.frames(1);
    h.feed.publishOutput({ agentId: "ag_9", itemId: "itm_9", chunk: "a\nb", stream: "assistant_text" });
    const [f] = await sse.frames(1);
    expect(f?.event).toBe("output");
    expect(f?.id).toBeUndefined();
    expect(JSON.parse(f?.data ?? "")).toMatchObject({ agentId: "ag_9", chunk: "a\nb" });
    await sse.cancel();
  });

  it("每 15 秒一条注释心跳；断开后清理订阅和定时器", async () => {
    const h = await makeHarness();
    const { sse } = await open(h);
    await sse.frames(1);
    // 心跳一个；网页会话的流还有一个巡检（会话吊销、过期时断开，sec-pairing-1）
    expect([...h.scheduler.timers.values()].map((t) => t.ms).sort((a, b) => a - b)).toEqual([WEB_STREAM_SWEEP_MS, HEARTBEAT_MS]);
    expect(h.feed.listeners.size).toBe(1);
    expect(h.feed.outputListeners.size).toBe(1);
    h.scheduler.tick();
    const [hb] = await sse.frames(1);
    expect(hb).toEqual({ comment: "ping" });
    await sse.cancel();
    expect(h.feed.listeners.size).toBe(0);
    expect(h.feed.outputListeners.size).toBe(0);
    expect(h.scheduler.timers.size).toBe(0);
  });

  it("参数不对返回 400，没有会话返回 401", async () => {
    const h = await makeHarness();
    expect((await h.request("HEAD", "/api/v1/events")).status).toBe(200);
    expect((await h.request("GET", "/api/v1/events?after=abc")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/events", { headers: { "Last-Event-ID": "-1" } })).status).toBe(400);
    expect((await h.request("GET", "/api/v1/events?streams=agent")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/events?streams=bogus:x")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/events?streams=agent:")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/events", { cookie: null })).status).toBe(401);
    expect(h.feed.listeners.size).toBe(0);
  });
});

describe("openEventStream", () => {
  function setup() {
    const store = new FakeReadStore();
    const feed = new FakeFeed();
    const scheduler = new ManualScheduler();
    return { store, feed, scheduler };
  }

  it("按页补发，筛选条件传给 eventsAfter", async () => {
    const { store, feed, scheduler } = setup();
    for (let i = 0; i < 7; i++) store.append(i % 2 === 0 ? agentEv("ag_1") : dotEv("dot_1"));
    const calls: unknown[] = [];
    const orig = store.eventsAfter.bind(store);
    store.eventsAfter = (after, limit, streams) => {
      calls.push([after, limit, streams]);
      return orig(after, limit, streams);
    };
    const body = openEventStream({ feed, output: feed, store, after: 0, streams: [{ kind: "agent", id: "ag_1" }], scheduler, pageSize: 2 });
    const frames = await new SseReader(body).frames(5);
    expect(frames.map((f) => f.id)).toEqual(["1", "3", "5", "7", "7"]);
    expect(frames[4]?.event).toBe("synchronized");
    expect(calls).toEqual([
      [0, 2, [{ kind: "agent", id: "ag_1" }]],
      [3, 2, [{ kind: "agent", id: "ag_1" }]],
    ]);
  });

  it("阈值可调", async () => {
    const { store, feed, scheduler } = setup();
    for (let i = 0; i < 3; i++) store.append(sysEv());
    const body = openEventStream({ feed, output: feed, store, after: 0, streams: null, scheduler, resyncThreshold: 2 });
    expect((await new SseReader(body).frames(1))[0]?.event).toBe("resync");
  });

  it("请求断开（signal）时清理", async () => {
    const { store, feed, scheduler } = setup();
    const ac = new AbortController();
    const body = openEventStream({ feed, output: feed, store, after: 0, streams: null, scheduler, signal: ac.signal });
    const r = new SseReader(body);
    await r.frames(1);
    ac.abort();
    expect(feed.listeners.size).toBe(0);
    expect(feed.outputListeners.size).toBe(0);
    expect(scheduler.timers.size).toBe(0);
    await expect(r.frames(1)).rejects.toThrow("SSE 流已结束");
  });

  it("客户端积压太多时断开", async () => {
    const { store, feed, scheduler } = setup();
    const body = openEventStream({ feed, output: feed, store, after: 0, streams: null, scheduler, maxBacklogFrames: 3 });
    for (let i = 0; i < 6; i++) commit({ store, feed });
    expect(feed.listeners.size).toBe(0);
    expect(scheduler.timers.size).toBe(0);
    const r = new SseReader(body);
    await r.frames(1);
  });

  it("读模型出错时关闭流", async () => {
    const { store, feed, scheduler } = setup();
    store.append(sysEv());
    store.eventsAfter = () => {
      throw new Error("db");
    };
    const errors: unknown[] = [];
    const body = openEventStream({ feed, output: feed, store, after: 0, streams: null, scheduler, onError: (e) => errors.push(e) });
    await expect(new SseReader(body).frames(1)).rejects.toThrow("SSE 流已结束");
    expect(errors).toHaveLength(1);
    expect(feed.listeners.size).toBe(0);
  });
});

describe("解析和格式", () => {
  it("formatSse", () => {
    expect(formatSse({ id: 3, event: "event", data: "{}" })).toBe("id: 3\nevent: event\ndata: {}\n\n");
    expect(formatSse({ event: "output", data: "a\nb" })).toBe("event: output\ndata: a\ndata: b\n\n");
  });

  it("parseAfter", () => {
    expect(parseAfter(undefined, undefined)).toBe(0);
    expect(parseAfter(undefined, "12")).toBe(12);
    expect(parseAfter("15", "12")).toBe(15);
    expect(parseAfter("", "12")).toBe(12);
    expect(parseAfter(undefined, "x")).toBeNull();
    expect(parseAfter(undefined, "-3")).toBeNull();
  });

  it("parseStreams", () => {
    const kinds = ["dot", "agent", "project", "system"];
    expect(parseStreams(undefined, kinds)).toBeNull();
    expect(parseStreams("", kinds)).toBeNull();
    expect(parseStreams("dot:dot_1, agent:ag_1", kinds)).toEqual([
      { kind: "dot", id: "dot_1" },
      { kind: "agent", id: "ag_1" },
    ]);
    expect(parseStreams("system:system", kinds)).toEqual([{ kind: "system", id: "system" }]);
    expect(parseStreams("x:1", kinds)).toHaveProperty("error");
  });
});
