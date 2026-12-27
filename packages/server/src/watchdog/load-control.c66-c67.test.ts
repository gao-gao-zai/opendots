// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Command, type CommandOutcome } from "@opendots/contracts";
import { FakeTime } from "../executor/testing.ts";
import { silentLogger } from "../executor/logger.ts";
import { InMemoryActivityTracker } from "./activity.ts";
import { Watchdog, type WatchdogDeps } from "./watchdog.ts";
import { FakeWorld, MIN, T0, makeAgent } from "./testing.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function accepted(cmd: Command): CommandOutcome {
  return { status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false };
}
function setup(count: number, overrides: Partial<WatchdogDeps> = {}) {
  const time = new FakeTime(Date.parse(T0) + 10 * MIN), world = new FakeWorld(), commands: Command[] = [];
  for (let i = 0; i < count; i++) world.putAgent(makeAgent({ id: "agent_" + String(i).padStart(5, "0") }));
  const dog = new Watchdog({ store: world.state, clock: time, scheduler: time,
    sink: { submit: async cmd => { commands.push(cmd); return accepted(cmd); } },
    settings: () => DEFAULT_SETTINGS, activity: new InMemoryActivityTracker(), logger: silentLogger,
    monotonicNow: () => 0, ...overrides });
  return { dog, world, commands, time };
}

describe("C66 watchdog time slices and stop", () => {
  it("串行 await 的每条慢提交都会计入同一巡检时间片，不等到第128条", async () => {
    let ms = 0;
    const commands: Command[] = [], yields: number[] = [];
    const h = setup(5, {
      monotonicNow: () => ms,
      sink: { submit: async cmd => { commands.push(cmd); ms += 9; return accepted(cmd); } },
      yieldControl: async () => { yields.push(commands.length); },
    });
    await h.dog.tick();
    expect(commands).toHaveLength(5);
    expect(yields[0]).toBe(1);
    expect(yields.slice(0, 4)).toEqual([1, 2, 3, 4]);
    expect(commands.map(cmd => cmd.body.type === "watchdog.fire" ? cmd.body.payload.objectId : "")).toEqual([
      "agent_00000", "agent_00001", "agent_00002", "agent_00003", "agent_00004",
    ]);
  });

  it("stop 等待在途提交完成，截断未提交后缀；手动重检只补后缀", async () => {
    const entered = deferred(), release = deferred(), commands: Command[] = [];
    const h = setup(4, { sink: { submit: async cmd => {
      commands.push(cmd);
      if (commands.length === 1) { entered.resolve(); await release.promise; }
      return accepted(cmd);
    } } });
    const ticking = h.dog.tick();
    await entered.promise;
    const stopping = h.dog.stop();
    expect(stopping).toBe(ticking);
    let stopped = false;
    void stopping.then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release.resolve();
    await stopping;
    expect(commands).toHaveLength(1);
    await h.dog.tick();
    expect(commands).toHaveLength(4);
    expect(new Set(commands.map(cmd => cmd.commandId)).size).toBe(4);
  });

  it("在提交完成边界停止，不再提交下一条；完整扫描前不删除未读后缀的去重", async () => {
    let stopOnSubmit = false;
    const commands: Command[] = [];
    let h: ReturnType<typeof setup>;
    h = setup(4, { sink: { submit: async cmd => {
      commands.push(cmd);
      if (stopOnSubmit) { stopOnSubmit = false; void h.dog.stop(); }
      return accepted(cmd);
    } } });
    await h.dog.tick();
    h.world.putAgent(makeAgent({ id: "agent_00000", version: 4 }));
    stopOnSubmit = true;
    await h.dog.tick();
    expect(commands).toHaveLength(5);
    await h.dog.tick();
    expect(commands).toHaveLength(5);
  });

  it("stop/start 跨越旧在途轮次时只留下一个定时器", async () => {
    const entered = deferred(), release = deferred();
    let first = true;
    const h = setup(1, { sink: { submit: async cmd => {
      if (first) { first = false; entered.resolve(); await release.promise; }
      return accepted(cmd);
    } } });
    h.dog.start();
    await h.time.advance(30_000);
    await entered.promise;
    const stopping = h.dog.stop();
    h.dog.start();
    expect(h.time.pending()).toBe(1);
    release.resolve();
    await stopping;
    expect(h.time.pending()).toBe(1);
    await h.time.advance(30_000);
    expect(h.time.pending()).toBe(1);
    await h.dog.stop();
    expect(h.time.pending()).toBe(0);
  });
});

describe("C67 reminder burst fairness and recovery", () => {
  it("快提交也有条数上限，顺序不变且始终最多一条在途", async () => {
    const commands: Command[] = [], checkpoints: number[] = [];
    let inFlight = 0, peak = 0;
    const h = setup(200, {
      sink: { submit: async cmd => {
        peak = Math.max(peak, ++inFlight);
        commands.push(cmd);
        await Promise.resolve();
        inFlight--;
        return accepted(cmd);
      } },
      yieldControl: async () => { checkpoints.push(commands.length); },
    });
    await h.dog.tick();
    expect(peak).toBe(1);
    expect(checkpoints[0]).toBeLessThanOrEqual(64);
    const edges = [0, ...checkpoints, commands.length];
    expect(edges.slice(1).every((edge, i) => edge - edges[i]! <= 64)).toBe(true);
    expect(commands.map(cmd => cmd.commandId)).toEqual(commands.map(cmd => cmd.commandId).sort());
  });

  it("大量已去重前缀仍让出，新增尾项在同轮最终得到处理", async () => {
    const checkpoints: number[] = [];
    let calls = 0;
    const h = setup(200, { yieldControl: async () => { calls++; } });
    await h.dog.tick();
    const before = h.commands.length;
    h.world.putAgent(makeAgent({ id: "zz_tail" }));
    calls = 0;
    await h.dog.tick();
    checkpoints.push(calls);
    expect(checkpoints[0]).toBeGreaterThanOrEqual(3);
    expect(h.commands.slice(before).map(cmd => cmd.body.type === "watchdog.fire" ? cmd.body.payload.objectId : "")).toEqual(["zz_tail"]);
  });

  it("让出尚未恢复时 stop，不会提交预读候选或重复已完成前缀", async () => {
    const yielded = deferred(), release = deferred();
    let pause = true;
    const h = setup(150, { yieldControl: async () => {
      if (pause) { pause = false; yielded.resolve(); await release.promise; }
    } });
    const ticking = h.dog.tick();
    await yielded.promise;
    const count = h.commands.length;
    expect(count).toBeLessThanOrEqual(64);
    const stopping = h.dog.stop();
    release.resolve();
    await Promise.all([ticking, stopping]);
    expect(h.commands).toHaveLength(count);
    await h.dog.tick();
    expect(h.commands).toHaveLength(150);
    expect(new Set(h.commands.map(cmd => cmd.commandId)).size).toBe(150);
  });

  it("无回执的 internal 拒绝下一轮重试，其余已成功提醒不重复", async () => {
    const commands: Command[] = [];
    let failed = false;
    const h = setup(2, { sink: { submit: async cmd => {
      commands.push(cmd);
      if (!failed) { failed = true; return { status: "rejected", commandId: cmd.commandId,
        code: "internal", message: "synthetic rollback", duplicate: false }; }
      return accepted(cmd);
    } } });
    await h.dog.tick();
    await h.dog.tick();
    expect(commands).toHaveLength(3);
    expect(commands[2]!.commandId).toBe(commands[0]!.commandId);
    expect(commands[1]!.commandId).not.toBe(commands[0]!.commandId);
  });
});
