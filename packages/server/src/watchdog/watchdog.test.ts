// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Settings, type StoredEvent } from "@opendots/contracts";
import type { OutputChunk } from "../types.ts";
import { silentLogger } from "../executor/logger.ts";
import { FakeSink, FakeTime } from "../executor/testing.ts";
import { InMemoryActivityTracker, connectActivity } from "./activity.ts";
import { Watchdog } from "./watchdog.ts";
import { FakeWorld, MIN, T0, makeAgent, makeRequest } from "./testing.ts";

function setup(settings: Settings = DEFAULT_SETTINGS) {
  const time = new FakeTime(T0);
  const world = new FakeWorld();
  const sink = new FakeSink();
  const activity = new InMemoryActivityTracker();
  let current = settings;
  const dog = new Watchdog({
    store: world.state,
    sink,
    clock: time,
    activity,
    settings: () => current,
    scheduler: time,
    logger: silentLogger,
  });
  const ids = () => sink.commands.map((c) => c.commandId);
  return { time, world, sink, activity, dog, ids, setSettings: (s: Settings) => (current = s) };
}

describe("Watchdog", () => {
  it("C84 截止时仅记住已提交的提醒前缀，重启扫描补齐，不重送也不跳项", async () => {
    const time = new FakeTime(T0), world = new FakeWorld(), sink = new FakeSink();
    for (let i = 0; i < 12; i++) world.putRequest(makeRequest({ id: "req_" + i.toString().padStart(2, "0") }));
    time.set(Date.parse(T0) + 15 * MIN);
    const sizes: number[] = [];
    const dog = new Watchdog({ store: world.state, clock: time, activity: new InMemoryActivityTracker(),
      settings: () => DEFAULT_SETTINGS, logger: silentLogger, sink: {
        submit: c => sink.submit(c),
        async submitReminderPrefix(commands) {
          sizes.push(commands.length);
          const results = await Promise.all(commands.slice(0, 3).map(c => sink.submit(c)));
          if (sizes.length === 1) void dog.stop();
          return results;
        },
      } });
    await dog.tick();
    expect(sink.commands).toHaveLength(3);
    await dog.tick();
    await dog.tick();
    expect(sizes[0]).toBe(8);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(8);
    expect(sink.commands.map(c => c.commandId)).toEqual(Array.from({ length: 12 }, (_, i) =>
      "cmd:wd:approval_waiting:req_" + i.toString().padStart(2, "0") + ":0:1"));
  });

  it("tick 提交 watchdog.fire，actor 为 watchdog；同一个编号只提交一次", async () => {
    const h = setup();
    h.world.putAgent(makeAgent({ status: "running", version: 2 }));
    h.time.set(Date.parse(T0) + 10 * MIN);
    await h.dog.tick();
    await h.dog.tick();
    expect(h.sink.commands).toEqual([
      {
        commandId: "cmd:wd:running_silent:ag_a:2",
        actor: "watchdog",
        issuedAt: h.time.now(),
        body: { type: "watchdog.fire", payload: { rule: "running_silent", objectId: "ag_a", version: 2, repeat: null } },
      },
    ]);
  });

  it("状态变了（版本变了）可以再触发一次", async () => {
    const h = setup();
    h.world.putAgent(makeAgent({ status: "running", version: 2 }));
    h.time.set(Date.parse(T0) + 10 * MIN);
    await h.dog.tick();
    h.world.putAgent(makeAgent({ status: "running", version: 3 }));
    await h.dog.tick();
    expect(h.ids()).toEqual(["cmd:wd:running_silent:ag_a:2", "cmd:wd:running_silent:ag_a:3"]);
  });

  it("审批提醒按间隔重复", async () => {
    const h = setup();
    h.world.putRequest(makeRequest({ id: "req_a" }));
    h.time.set(Date.parse(T0) + 15 * MIN);
    await h.dog.tick();
    h.time.set(Date.parse(T0) + 30 * MIN);
    await h.dog.tick();
    h.time.set(Date.parse(T0) + 45 * MIN);
    await h.dog.tick();
    expect(h.ids()).toEqual(["cmd:wd:approval_waiting:req_a:0:1", "cmd:wd:approval_waiting:req_a:0:2"]);
  });

  it("提交抛错的下一次再试", async () => {
    const h = setup();
    h.world.putAgent(makeAgent({ status: "running" }));
    h.time.set(Date.parse(T0) + 10 * MIN);
    let fail = true;
    h.sink.onSubmit = () => {
      if (fail) {
        fail = false;
        throw new Error("busy");
      }
    };
    await h.dog.tick();
    expect(h.sink.commands).toEqual([]);
    await h.dog.tick();
    expect(h.sink.commands).toHaveLength(1);
  });

  it("start() 按 intervalSec 定时检查，间隔改了下一次生效；stop() 后不再检查", async () => {
    const h = setup();
    h.world.putAgent(makeAgent({ status: "running", version: 1 }));
    h.dog.start();
    expect(h.time.nextAt()).toBe(Date.parse(T0) + 30_000);
    await h.time.advance(10 * MIN - 1);
    expect(h.sink.commands).toEqual([]);
    // 10 分钟后的第一次检查（30 秒一次，第 20 次正好在 10 分钟）
    await h.time.advance(1);
    expect(h.ids()).toEqual(["cmd:wd:running_silent:ag_a:1"]);
    h.setSettings({ ...DEFAULT_SETTINGS, watchdog: { ...DEFAULT_SETTINGS.watchdog, intervalSec: 5 } });
    await h.time.advance(30_000);
    expect(h.time.nextAt()).toBe(h.time.nowMs() + 5_000);
    h.dog.stop();
    expect(h.time.pending()).toBe(0);
    h.world.putAgent(makeAgent({ status: "running", version: 2 }));
    await h.time.advance(60 * MIN);
    expect(h.ids()).toEqual(["cmd:wd:running_silent:ag_a:1"]);
  });

  it("活动追踪：适配器事件和输出增量推迟 running_silent", async () => {
    const h = setup();
    const outputs = new Set<(c: OutputChunk) => void>();
    const output = {
      publishOutput: (c: OutputChunk) => {
        for (const l of outputs) l(c);
      },
      subscribeOutput: (l: (c: OutputChunk) => void) => {
        outputs.add(l);
        return () => outputs.delete(l);
      },
    };
    const off = connectActivity({ activity: h.activity, clock: h.time, events: h.world, output });
    h.world.putAgent(makeAgent({ status: "running", version: 1 }));
    h.time.set(Date.parse(T0) + 8 * MIN);
    output.publishOutput({ agentId: "ag_a", itemId: "itm_1", chunk: "x", stream: "command_output" });
    h.time.set(Date.parse(T0) + 12 * MIN);
    await h.dog.tick();
    expect(h.sink.commands).toEqual([]);
    h.time.set(Date.parse(T0) + 18 * MIN);
    await h.dog.tick();
    expect(h.sink.commands).toHaveLength(1);
    off();
    expect(h.world.listenerCount()).toBe(0);
    expect(outputs.size).toBe(0);
  });
});

describe("InMemoryActivityTracker / connectActivity", () => {
  it("只保留最晚的时间", () => {
    const t = new InMemoryActivityTracker();
    expect(t.lastActivity("ag_a")).toBeNull();
    t.touch("ag_a", 200);
    t.touch("ag_a", 100);
    expect(t.lastActivity("ag_a")).toBe(200);
    t.forget("ag_a");
    expect(t.lastActivity("ag_a")).toBeNull();
  });

  it("只有 Agent 流上、来自适配器或 MCP 的事件算动静", () => {
    const time = new FakeTime(T0);
    const activity = new InMemoryActivityTracker();
    const listeners: ((e: StoredEvent) => void)[] = [];
    connectActivity({
      activity,
      clock: time,
      events: {
        subscribe: (l) => {
          listeners.push(l);
          return () => {};
        },
      },
    });
    const ev = (commandId: string | null, streamKind: StoredEvent["streamKind"] = "agent"): StoredEvent => ({
      sequence: 1,
      eventId: "evt:1",
      streamKind,
      streamId: "ag_a",
      streamVersion: 1,
      commandId,
      occurredAt: T0,
      body: { type: "agent.updated", payload: makeAgent() },
    });
    const emit = (e: StoredEvent) => {
      for (const l of listeners) l(e);
    };
    emit(ev("cmd:eff:eff_1"));
    emit(ev(null));
    emit(ev("cmd:ing:ag_a:1:5", "dot"));
    expect(activity.lastActivity("ag_a")).toBeNull();
    time.set(Date.parse(T0) + 1000);
    emit(ev("cmd:ing:ag_a:1:5"));
    expect(activity.lastActivity("ag_a")).toBe(Date.parse(T0) + 1000);
    time.set(Date.parse(T0) + 2000);
    emit(ev("cmd:mcp:ag_a:1:9"));
    expect(activity.lastActivity("ag_a")).toBe(Date.parse(T0) + 2000);
  });
});
