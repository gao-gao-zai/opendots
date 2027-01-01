// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { DotOutputFrame, DotOutputUpdate, StoredEvent } from "@opendots/contracts";
import { LiveEvents } from "./eventStream.ts";
import type { EventSourceLike, Scheduler } from "./eventStream.ts";
import type { OutputFrame } from "./outputStore.ts";
import { agent, stored } from "../test/fixtures.ts";

class FakeSource implements EventSourceLike {
  readyState = 0;
  closed = false;
  readonly url: string;
  private readonly listeners = new Map<string, ((ev: MessageEvent) => void)[]>();
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, listener: (ev: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data?: unknown, lastEventId = ""): void {
    const ev = { data: data === undefined ? undefined : JSON.stringify(data), lastEventId } as MessageEvent;
    for (const l of this.listeners.get(type) ?? []) l(ev);
  }
  open(): void {
    this.readyState = 1;
    this.emit("open");
  }
  fail(closed: boolean): void {
    this.readyState = closed ? 2 : 0;
    this.emit("error");
  }
}

class FakeScheduler implements Scheduler {
  pending: { fn: () => void; ms: number; id: number }[] = [];
  private next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.pending.push({ fn, ms, id });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.pending = this.pending.filter((p) => p.id !== handle);
  }
  runAll(): void {
    const due = this.pending;
    this.pending = [];
    for (const p of due) p.fn();
  }
}

function setup(opts: { auth?: () => Promise<boolean>; initialAfter?: number } = {}) {
  const sources: FakeSource[] = [];
  const events: StoredEvent[] = [];
  const outputs: OutputFrame[] = [];
  const dotOutputs: DotOutputUpdate[] = [];
  const resyncs: number[] = [];
  let firstSyncs = 0, experienceChanges = 0;
  const scheduler = new FakeScheduler();
  const live = new LiveEvents({
    url: "/api/v1/events",
    createSource: (url) => {
      const s = new FakeSource(url);
      sources.push(s);
      return s;
    },
    scheduler,
    onEvent: (e) => events.push(e),
    onOutput: (o) => outputs.push(o),
    onDotOutput: (o) => dotOutputs.push(o),
    onResync: (s) => resyncs.push(s),
    onExperienceChanged: () => experienceChanges++,
    onFirstSync: () => firstSyncs++,
    checkAuth: opts.auth,
    backoffMs: [100, 200],
    initialAfter: opts.initialAfter ?? null,
  });
  return { live, sources, events, outputs, dotOutputs, resyncs, scheduler, experienceChanges: () => experienceChanges, firstSyncs: () => firstSyncs };
}

/** 等 checkAuth 的 Promise 和后面的 connect 跑完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("LiveEvents", () => {
  it("按序号去重，synchronized 后进入实时，第一次同步时通知调用方", () => {
    const t = setup();
    t.live.start();
    expect(t.sources[0]!.url).toBe("/api/v1/events");
    expect(t.live.status.get().state).toBe("connecting");
    const s = t.sources[0]!;
    s.open();
    expect(t.live.status.get().state).toBe("replaying");
    s.emit("event", stored({ type: "agent.updated", payload: agent() }, 5), "5");
    s.emit("event", stored({ type: "agent.updated", payload: agent() }, 5), "5"); // 重复
    s.emit("event", stored({ type: "agent.updated", payload: agent() }, 4), "4"); // 更旧
    s.emit("synchronized", { sequence: 7 });
    expect(t.events.map((e) => e.sequence)).toEqual([5]);
    expect(t.live.status.get()).toEqual({ state: "live", lastSequence: 7 });
    expect(t.live.hasSeen(7)).toBe(true);
    expect(t.live.hasSeen(8)).toBe(false);
    expect(t.firstSyncs()).toBe(1);
    s.emit("experience-changed", {});
    expect(t.experienceChanges()).toBe(1);
    s.emit("synchronized", { sequence: 7 });
    expect(t.experienceChanges()).toBe(2);
    expect(t.firstSyncs()).toBe(1);
    s.emit("event", stored({ type: "agent.updated", payload: agent() }, 8), "8");
    expect(t.live.lastSequence).toBe(8);
  });

  it("resync 让调用方重新拉取，并从新的序号继续", () => {
    const t = setup({ initialAfter: 3 });
    t.live.start();
    expect(t.sources[0]!.url).toBe("/api/v1/events?after=3");
    const s = t.sources[0]!;
    s.open();
    s.emit("resync", { sequence: 2000 });
    expect(t.resyncs).toEqual([2000]);
    s.emit("event", stored({ type: "agent.updated", payload: agent() }, 1500));
    expect(t.events).toEqual([]);
    s.emit("event", stored({ type: "agent.updated", payload: agent() }, 2001));
    expect(t.events.map((e) => e.sequence)).toEqual([2001]);
  });

  it("output 帧交给输出缓存，坏的帧忽略", () => {
    const t = setup();
    t.live.start();
    const s = t.sources[0]!;
    s.emit("output", { agentId: "ag_1", itemId: "itm_1", chunk: "ok\n", stream: "command_output" });
    s.emit("output", { agentId: "ag_1" });
    expect(t.outputs).toEqual([{ agentId: "ag_1", itemId: "itm_1", chunk: "ok\n", stream: "command_output" }]);
  });

  it("浏览器自己重连时不另开连接；它放弃后按退避重连，带上最后的序号", async () => {
    const t = setup({ auth: async () => true });
    t.live.start();
    const s = t.sources[0]!;
    s.open();
    s.emit("synchronized", { sequence: 10 });
    s.fail(false);
    expect(t.live.status.get().state).toBe("reconnecting");
    expect(t.sources).toHaveLength(1);
    s.fail(true);
    expect(s.closed).toBe(true);
    expect(t.scheduler.pending.map((p) => p.ms)).toEqual([100]);
    t.scheduler.runAll();
    await flush();
    expect(t.sources).toHaveLength(2);
    expect(t.sources[1]!.url).toBe("/api/v1/events?after=10");
    // 旧连接上迟到的帧不再处理。
    s.emit("event", stored({ type: "agent.updated", payload: agent() }, 11));
    expect(t.events).toEqual([]);
    // 再失败一次，退避变长；同步成功后清零。
    t.sources[1]!.fail(true);
    expect(t.scheduler.pending.map((p) => p.ms)).toEqual([200]);
    t.scheduler.runAll();
    await flush();
    t.sources[2]!.open();
    t.sources[2]!.emit("synchronized", { sequence: 12 });
    expect(t.firstSyncs()).toBe(1);
    t.sources[2]!.fail(true);
    expect(t.scheduler.pending.map((p) => p.ms)).toEqual([100]);
  });

  it("Dot 的快照和更新不改变事件序号，重连空快照照样交给缓存，旧连接和坏帧忽略", async () => {
    const t = setup();
    const item: DotOutputFrame = { dotId: "dot_1", sessionId: "dss_1", streamId: "stream_1", text: "你好", status: "streaming", ordinal: null };
    t.live.start();
    const s = t.sources[0]!;
    s.open();
    s.emit("synchronized", { sequence: 10 });
    s.emit("dot-output", { type: "snapshot", items: [item] });
    s.emit("dot-output", { type: "update", item: { ...item, status: "complete", ordinal: 3 } });
    for (const bad of [null, {}, { type: "snapshot", items: [null] }, { type: "update", item: { ...item, text: 2 } }, { type: "update", item: { ...item, status: "other" } }, { type: "update", item: { ...item, ordinal: -1 } }]) s.emit("dot-output", bad);
    expect(t.dotOutputs).toHaveLength(2);
    expect(t.live.lastSequence).toBe(10);
    s.fail(true);
    t.scheduler.runAll();
    await flush();
    s.emit("dot-output", { type: "snapshot", items: [item] });
    t.sources[1]!.open();
    t.sources[1]!.emit("synchronized", { sequence: 10 });
    t.sources[1]!.emit("dot-output", { type: "snapshot", items: [] });
    expect(t.dotOutputs).toEqual([
      { type: "snapshot", items: [item] },
      { type: "update", item: { ...item, status: "complete", ordinal: 3 } },
      { type: "snapshot", items: [] },
    ]);
    expect(t.sources[1]!.url).toBe("/api/v1/events?after=10");
  });

  it("没登录（401）时停下，不再重连", async () => {
    const t = setup({ auth: async () => false });
    t.live.start();
    t.sources[0]!.fail(true);
    t.scheduler.runAll();
    await flush();
    expect(t.sources).toHaveLength(1);
    expect(t.live.status.get().state).toBe("closed");
  });

  it("stop 取消等待中的重连", () => {
    const t = setup();
    t.live.start();
    t.sources[0]!.fail(true);
    expect(t.scheduler.pending).toHaveLength(1);
    t.live.stop();
    expect(t.scheduler.pending).toHaveLength(0);
    expect(t.live.status.get().state).toBe("closed");
  });
});
