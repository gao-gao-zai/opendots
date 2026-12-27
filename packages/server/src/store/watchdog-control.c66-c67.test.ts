// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Command } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { CommandBus } from "../bus/command-bus.ts";
import { EffectExecutor } from "../executor/executor.ts";
import { SqliteEffectStore } from "../executor/store.ts";
import { silentLogger } from "../executor/logger.ts";
import { InMemoryActivityTracker } from "../watchdog/activity.ts";
import { Watchdog } from "../watchdog/watchdog.ts";
import { fx } from "./fixtures.ts";
import { listFixture } from "./list-testing.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => { fixtures.splice(0).forEach(f => f.close()); });
const now = "2026-11-15T00:00:00.000Z", old = "2026-11-14T00:00:00.000Z";
const clock = { now: () => now, nowMs: () => Date.parse(now) };
function setup() {
  const f = listFixture({ orders: 0 }); fixtures.push(f);
  f.db.tx(() => {
    for (let i = 0; i < 150; i++) f.projector.upsert("requests", fx.request({
      id: "due_" + String(i).padStart(5, "0"), agentId: null, kind: "agent_approval", createdAt: old,
    }));
  });
  return f;
}

describe("C66/C67 production watchdog command interleaving", () => {
  it("提醒突发时停止命令在下一个时间片提交，提交后仍把在途动作的中止信号交给真实执行器", async () => {
    const f = setup(), effects = new SqliteEffectStore(f.db.raw);
    f.projector.upsert("agents", fx.agent({ id: "stop_target", dotId: "dot_0", workOrderId: null,
      status: "running", sessionLoaded: true, currentTurnId: "stop_turn", updatedAt: now, lastActivityAt: now }));
    f.projector.upsert("agentTurns", fx.agentTurn({ id: "stop_turn", agentId: "stop_target", startedAt: now }));
    effects.insert({ effectId: "running_send", commandId: "seed_send", queueKey: "agent:stop_target",
      body: { type: "agent.send", payload: { agentId: "stop_target", turnId: "stop_turn", text: "offline", outboxIds: [] } },
      createdAt: now, availableAt: now });
    let serial = 0, ms = 0, abortObserved = false, submittedStop = false;
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    let executor: EffectExecutor | undefined;
    const bus = new CommandBus({ db: f.db, store: f.store, clock, ids: { newId: kind => kind + "_" + ++serial },
      // Both the scanner and the commit budget see the simulated 9 ms per decision.
      monotonicNow: () => ms,
      decide: (view, cmd, ctx) => { ms += 9; return decide(view, cmd, ctx); },
      onCommitted: info => executor?.notifyCommitted(info), logger: silentLogger });
    executor = new EffectExecutor({ effects, sink: bus, clock, maxAttempts: () => 1, logger: silentLogger,
      // Only the synthetic in-flight action runs. The process stop stays
      // pending: observing AbortSignal is not a claim of native process exit.
      canStart: effect => effect.body.type === "agent.send",
      handlers: { "agent.send": async (_record, ctx) => {
        started();
        return new Promise<never>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => { abortObserved = true; reject(new Error("synthetic aborted")); }, { once: true });
        });
      } } });
    const commands: string[] = [];
    const off = bus.subscribe(event => {
      if (event.commandId && commands.at(-1) !== event.commandId) commands.push(event.commandId);
    });
    const dog = new Watchdog({ store: f.store, sink: bus, clock, activity: new InMemoryActivityTracker(),
      settings: () => DEFAULT_SETTINGS, logger: silentLogger, monotonicNow: () => ms,
      yieldControl: async () => {
        expect(f.db.inTransaction).toBe(false);
        if (submittedStop || !commands.some(id => id.startsWith("cmd:wd:approval_waiting:"))) return;
        submittedStop = true;
        const result = await bus.submit({ commandId: "owner_stop", actor: "user", issuedAt: now,
          body: { type: "agent.stop", payload: { agentId: "stop_target", by: "user", reason: "C66 offline stop" } } });
        expect(result.status).toBe("accepted");
        expect(abortObserved).toBe(true);
      } });
    try {
      executor.start();
      await entered;
      await dog.tick();
      await executor.stop({ abort: true });
      await bus.idle();
      expect(submittedStop).toBe(true);
      expect(commands[1]).toBe("owner_stop");
      expect(effects.get("running_send")).toMatchObject({ status: "cancelled", stopRequested: true, attemptCount: 1 });
      expect(f.store.get("agents", "stop_target")?.status).toBe("stopping");
      expect(f.store.get("requests", "due_00149")?.reminders).toBeGreaterThan(0);
      expect(f.store.receipt("owner_stop")?.status).toBe("accepted");
    } finally {
      await dog.stop();
      await executor.stop({ abort: true });
      off();
    }
  });

  it("有界提醒让出时，原FIFO、重复回执及出队授权检查继续生效", async () => {
    const f = setup();
    f.projector.upsert("workOrders", fx.workOrder({ id: "target", status: "working", managed: {
      goalId: "target", goalTitle: "C67", revision: 1, scope: { kind: "materials" },
      criteria: [], dependsOn: [], paused: false, history: [],
    } }));
    let serial = 0, ms = 0, checked = false, authorized = true;
    const bus = new CommandBus({ db: f.db, store: f.store, clock, ids: { newId: kind => kind + "_" + ++serial },
      // Both the scanner and the commit budget see the simulated 9 ms per decision.
      monotonicNow: () => ms,
      decide: (view, cmd, ctx) => { ms += 9; return decide(view, cmd, ctx); }, logger: silentLogger });
    const pause: Command = { commandId: "owner_pause", actor: "user", issuedAt: now,
      body: { type: "work_order.control", payload: { workOrderId: "target", revision: 1, action: "pause" } } };
    const order: string[] = [];
    const off = bus.subscribe(event => { if (event.commandId && order.at(-1) !== event.commandId) order.push(event.commandId); });
    const dog = new Watchdog({ store: f.store, sink: bus, clock, activity: new InMemoryActivityTracker(),
      settings: () => DEFAULT_SETTINGS, logger: silentLogger, monotonicNow: () => ms,
      yieldControl: async () => {
        expect(f.db.inTransaction).toBe(false);
        if (checked || !order.length) return;
        checked = true;
        const accepted = bus.submit(pause);
        const guarded = bus.submitGuarded(pause, () => authorized);
        authorized = false;
        expect(await accepted).toMatchObject({ status: "accepted", duplicate: false });
        expect(await guarded).toMatchObject({ status: "rejected", code: "forbidden", duplicate: false });
        expect(await bus.submit(pause)).toMatchObject({ status: "accepted", duplicate: true });
      } });
    try {
      await dog.tick(); await bus.idle();
      expect(checked).toBe(true);
      expect(order[0]?.startsWith("cmd:wd:approval_waiting:due_00000:0:")).toBe(true);
      expect(order[1]).toBe("owner_pause");
      expect(order[2]?.startsWith("cmd:wd:approval_waiting:due_00001:0:")).toBe(true);
      expect(f.store.get("workOrders", "target")?.managed?.paused).toBe(true);
      expect(f.store.get("requests", "due_00149")?.reminders).toBeGreaterThan(0);
    } finally { await dog.stop(); off(); }
  });
});
