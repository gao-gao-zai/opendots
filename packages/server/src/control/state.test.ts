// SPDX-License-Identifier: GPL-3.0-or-later
// state 的各个字段和发送时机（m6-spec 4.8）：phase 的对照表逐行、库关了沿用上一次的、合并 500 毫秒内的变化、phase 变了马上发、
// arm() 之前不发、stop() 以后不发。定时器用假的，不真的等。
import type { ControlState, PlatformPause } from "@opendots/contracts";
import { describe, expect, it, vi } from "vitest";
import type { GatePhase } from "../runtime/gate.ts";
import { controlPhase, readControlState, realTimers, StateReporter, type PhaseInput, type ReporterTimers, type StateSource } from "./state.ts";

const svc = (gatePhase: GatePhase, o: Partial<NonNullable<PhaseInput["service"]>> = {}): PhaseInput["service"] => ({
  gatePhase,
  confirmMove: false,
  locked: false,
  httpUp: true,
  ...o,
});

describe("controlPhase：第 4.8 节的对照表", () => {
  const rows: [string, PhaseInput, ControlState["phase"]][] = [
    ["还没建服务", { service: null, moving: false, closing: false }, "starting"],
    ["starting、HTTP 没起（有挡着的也一样）", { service: svc("starting", { httpUp: false, locked: true, confirmMove: true }), moving: false, closing: false }, "starting"],
    ["starting、没有挡着的", { service: svc("starting"), moving: false, closing: false }, "starting"],
    ["starting、confirm_move", { service: svc("starting", { confirmMove: true }), moving: false, closing: false }, "confirm_move"],
    ["starting、confirm_move 和 locked 都有：先确认目录", { service: svc("starting", { confirmMove: true, locked: true }), moving: false, closing: false }, "confirm_move"],
    ["starting、locked", { service: svc("starting", { locked: true }), moving: false, closing: false }, "locked"],
    ["open", { service: svc("open"), moving: false, closing: false }, "open"],
    ["open、有搬家标记（quiesce 之前）", { service: svc("open"), moving: true, closing: false }, "open"],
    ["open、有关闭标记（stop 之前）", { service: svc("open"), moving: false, closing: true }, "open"],
    ["quiesced、有搬家标记、没有关闭标记", { service: svc("quiesced"), moving: true, closing: false }, "moving"],
    ["stopped、有搬家标记、没有关闭标记（HTTP 也关了）", { service: svc("stopped", { httpUp: false }), moving: true, closing: false }, "moving"],
    ["quiesced、搬家中又要关闭", { service: svc("quiesced"), moving: true, closing: true }, "stopping"],
    ["quiesced、没有标记", { service: svc("quiesced"), moving: false, closing: false }, "stopping"],
    ["quiesced、关闭标记", { service: svc("quiesced"), moving: false, closing: true }, "stopping"],
    ["stopped、关闭标记", { service: svc("stopped", { httpUp: false }), moving: false, closing: true }, "stopping"],
    ["stopped、没有标记", { service: svc("stopped", { httpUp: false }), moving: false, closing: false }, "stopping"],
  ];
  for (const [name, input, want] of rows) it(`${name} → ${want}`, () => expect(controlPhase(input)).toBe(want));
});

/** 假的服务：关口、HTTP、库都能改；closed 为 true 时读库抛错（stop() 以后）。 */
function fakeApp(o: { phase?: GatePhase; holds?: ("confirm_move" | "locked")[]; port?: number | null; moving?: boolean; pending?: number; running?: number; paused?: PlatformPause | null } = {}) {
  const st = { phase: o.phase ?? "open", holds: new Set(o.holds ?? []), port: o.port === undefined ? 4321 : o.port, moving: o.moving ?? false, pending: o.pending ?? 0, running: o.running ?? 0, paused: o.paused ?? null, closed: false };
  const check = () => {
    if (st.closed) throw new Error("database is not open");
  };
  const app = {
    gateControl: { phase: () => st.phase, isHeld: (h: "confirm_move" | "locked") => st.holds.has(h) },
    get http() {
      return st.port === null ? null : { port: st.port };
    },
    paths: { dataDir: "/data/a" },
    moving: () => st.moving,
    store: {
      find: (c: string) => {
        check();
        return Array.from({ length: c === "requests" ? st.pending : st.running });
      },
      platformState: () => {
        check();
        return st.paused;
      },
    },
  } as unknown as StateSource;
  return { app, st };
}

describe("readControlState", () => {
  it("各字段：url 用实际端口、pending 是待处理的请求、runningAgents、paused、dataDir、version", () => {
    const paused: PlatformPause = { since: "2026-11-21T00:00:00.000Z", by: "tray" };
    const { app } = fakeApp({ port: 50123, pending: 3, running: 2, paused });
    expect(readControlState({ app, closing: false, version: "9.9.9", previous: null })).toEqual({
      phase: "open",
      paused,
      url: "http://127.0.0.1:50123/",
      pending: 3,
      runningAgents: 2,
      dataDir: "/data/a",
      version: "9.9.9",
    });
  });

  it("还没建服务：starting，url、dataDir 为 null，计数为 0", () => {
    expect(readControlState({ app: null, closing: false, version: "1", previous: null })).toEqual({
      phase: "starting",
      paused: null,
      url: null,
      pending: 0,
      runningAgents: 0,
      dataDir: null,
      version: "1",
    });
  });

  it("库关了（stop() 以后）：计数和 paused 沿用上一次的；HTTP 关了 url 为 null", () => {
    const { app, st } = fakeApp({ pending: 4, running: 1, paused: { since: "2026-11-21T00:00:00.000Z", by: "web" } });
    const prev = readControlState({ app, closing: false, version: "1", previous: null });
    st.closed = true;
    st.port = null;
    st.phase = "stopped";
    st.moving = true;
    expect(readControlState({ app, closing: false, version: "1", previous: prev })).toEqual({ ...prev, phase: "moving", url: null });
  });
});

/**
 * 假时钟和定时器：advance() 推进时间并按到期顺序调。定时器按真实流逝的时间（mono）排；
 * now() 另加一个偏移，jump() 只改偏移——模拟注入的时钟被往回调了，而定时器照常（setTimeout 本来就不看墙上时钟）。
 */
function fakeTimers(): ReporterTimers & { advance(ms: number): void; jump(ms: number): void; pending(): number } {
  let mono = 1_000_000;
  let offset = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => mono + offset,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: mono + ms, fn });
      return id;
    },
    clearTimeout: (h) => {
      timers.delete(h as number);
    },
    advance(ms: number) {
      const end = mono + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        mono = due[1].at;
        due[1].fn();
      }
      mono = end;
    },
    /** now() 直接跳（可以是负的，模拟往回调），不触发、不挪定时器。 */
    jump(ms: number) {
      offset += ms;
    },
    pending: () => timers.size,
  };
}

function harness(o: { pollMs?: number } = {}) {
  const t = fakeTimers();
  const { app, st } = fakeApp();
  const sent: ControlState[] = [];
  const r = new StateReporter({
    read: (previous) => readControlState({ app, closing: false, version: "1", previous }),
    send: (s) => sent.push(s),
    timers: t,
    pollMs: o.pollMs ?? 0,
  });
  return { t, st, sent, r };
}

describe("StateReporter：什么时候发", () => {
  it("arm() 之前不发（已知的启动失败之前 stdout 上只有 hello、fatal）；arm() 时马上发一次", () => {
    const h = harness();
    h.r.poke();
    h.t.advance(5_000);
    expect(h.sent).toEqual([]);
    h.r.arm();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ phase: "open", pending: 0 });
  });

  it("字段没变不发", () => {
    const h = harness();
    h.r.arm();
    h.t.advance(1_000);
    h.r.poke();
    h.r.poke();
    expect(h.sent).toHaveLength(1);
  });

  it("离上一次不到 500 毫秒的变化合并：到 500 毫秒时发最新的一份", () => {
    const h = harness();
    h.r.arm();
    h.t.advance(100);
    h.st.pending = 1;
    h.r.poke();
    h.t.advance(100);
    h.st.pending = 2;
    h.st.running = 1;
    h.r.poke();
    expect(h.sent).toHaveLength(1);
    h.t.advance(299);
    expect(h.sent).toHaveLength(1);
    h.t.advance(1);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatchObject({ pending: 2, runningAgents: 1 });
    // 合并期间又改回原样：到点时和上一次一样就不发
    h.t.advance(100);
    h.st.pending = 5;
    h.r.poke();
    h.st.pending = 2;
    h.t.advance(500);
    expect(h.sent).toHaveLength(2);
  });

  it("离上一次已经过了 500 毫秒：马上发", () => {
    const h = harness();
    h.r.arm();
    h.t.advance(600);
    h.st.pending = 7;
    h.r.poke();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.pending).toBe(7);
  });

  it("phase 变了马上发，不等 500 毫秒（带上这时别的字段，取消等着的那一份）", () => {
    const h = harness();
    h.r.arm();
    h.t.advance(50);
    h.st.pending = 1;
    h.r.poke();
    expect(h.sent).toHaveLength(1);
    h.st.phase = "quiesced";
    h.st.moving = true;
    h.r.poke();
    expect(h.sent.map((s) => s.phase)).toEqual(["open", "moving"]);
    expect(h.sent[1]!.pending).toBe(1);
    h.t.advance(1_000);
    expect(h.sent).toHaveLength(2);
  });

  it("兜底：每秒看一次（关口的订阅不报 starting → quiesced 这种）", () => {
    const h = harness({ pollMs: 1_000 });
    h.r.arm();
    h.st.pending = 3;
    h.t.advance(999);
    expect(h.sent).toHaveLength(1);
    h.t.advance(1);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.pending).toBe(3);
  });

  it("时钟往回跳 1 小时：下一次字段变化还是在 500 毫秒内发出（合并延迟夹在 [0, 500]），之后照常", () => {
    const h = harness({ pollMs: 1_000 });
    h.r.arm();
    h.t.jump(-3_600_000);
    h.st.pending = 4;
    h.r.poke();
    h.t.advance(500);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.pending).toBe(4);
    // 兜底照常：下一次变化不用等手动 poke
    h.st.running = 2;
    h.t.advance(1_000);
    expect(h.sent.at(-1)!.runningAgents).toBe(2);
  });

  it("真的时钟是单调时钟（performance.now），墙上时钟改了不影响", () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 3_600_000);
    try {
      expect(Math.abs(realTimers.now() - performance.now())).toBeLessThan(1_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("stop() 以后不再发，定时器都停掉", () => {
    const h = harness({ pollMs: 1_000 });
    h.r.arm();
    h.st.pending = 1;
    h.t.advance(10);
    h.r.poke();
    h.r.stop();
    expect(h.t.pending()).toBe(0);
    h.st.phase = "stopped";
    h.r.poke();
    h.t.advance(10_000);
    expect(h.sent).toHaveLength(1);
  });

  it("读的时候出错不崩，也不发", () => {
    const t = fakeTimers();
    const sent: ControlState[] = [];
    const r = new StateReporter({
      read: () => {
        throw new Error("坏了");
      },
      send: (s) => sent.push(s),
      timers: t,
      pollMs: 0,
    });
    expect(() => r.arm()).not.toThrow();
    expect(sent).toEqual([]);
  });
});
