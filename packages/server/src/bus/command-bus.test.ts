// SPDX-License-Identifier: GPL-3.0-or-later
import { CommandRejected, type Command, type EventBody, type IdKind, type StoredEvent } from "@opendots/contracts";
import type { DecideContext, DecideOutput, StateView } from "@opendots/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import type { Clock, IdGen } from "../types.ts";
import { CommandBus, type CommandBusDeps, type CommittedInfo } from "./command-bus.ts";

const T0 = Date.parse("2026-11-15T00:00:00.000Z");

function fakeClock(): Clock {
  let ms = T0;
  return {
    now: () => new Date((ms += 1000)).toISOString(),
    nowMs: () => ms,
  };
}

function fakeIds(): IdGen {
  const n = new Map<string, number>();
  return {
    newId(kind: IdKind) {
      const v = (n.get(kind) ?? 0) + 1;
      n.set(kind, v);
      return `${kind}_${v}`;
    },
  };
}

function cmd(commandId: string, notificationId = "ntf_1"): Command {
  return { commandId, actor: "user", issuedAt: "2026-11-15T00:00:00.000Z", body: { type: "notification.read", payload: { notificationId } } };
}

function terminal(commandId: string): Command {
  const at = new Date(T0).toISOString();
  return { commandId, actor: "adapter", issuedAt: at, body: {
    type: "agent.event.ingest", payload: {
      agentId: commandId, generation: 1, seq: 1, at,
      event: { type: "turn.terminal", turnId: commandId, nativeTurnId: null, status: "completed", failure: null },
    },
  } };
}

function out(p: Partial<DecideOutput>): DecideOutput {
  return { events: [], effects: [], cancelEffectIds: [], stopRequestedEffectIds: [], result: null, ...p };
}

type DecideFn = (view: StateView, c: Command, ctx: DecideContext) => DecideOutput;

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup(decide: DecideFn, extra: Partial<CommandBusDeps> = {}) {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const errors: unknown[] = [];
  const spy = vi.fn(decide);
  const bus = new CommandBus({
    db,
    store,
    decide: spy,
    clock: fakeClock(),
    ids: fakeIds(),
    logger: { error: (m, d) => errors.push([m, d]) },
    ...extra,
  });
  return { db, store, bus, decide: spy, errors };
}

const ntf = (id: string, o: Parameters<typeof fx.notification>[0] = {}): EventBody => ({
  type: "notification.updated",
  payload: fx.notification({ id, ...o }),
});

describe("限量提醒提交", () => {
  function reminder(id: string): Command {
    return { commandId: id, actor: "watchdog", issuedAt: new Date(T0).toISOString(),
      body: { type: "watchdog.fire", payload: { rule: "approval_waiting", objectId: id, version: 0, repeat: 1 } } };
  }
  it("待处理数和 64 条回调上限按命令计，不能跨过合批边界", async () => {
    const deferred: (() => void)[] = [];
    const { bus } = setup((_view, c) => out({ events: [ntf(c.commandId)] }),
      { batchSize: 63, monotonicNow: () => 0, defer: fn => deferred.push(fn) });
    const before = Array.from({ length: 63 }, (_, i) => bus.submit(reminder("single_" + i)));
    const group = bus.submitReminderPrefix([reminder("batch_1"), reminder("batch_2")]);
    expect(bus.pending).toBe(65);
    const boundary = bus.pendingCallbacksSettled();
    expect(boundary).not.toBeNull();
    await boundary;
    expect(bus.pending).toBe(2);
    expect(deferred).toHaveLength(1);
    deferred.shift()!();
    expect(await group).toHaveLength(2);
    await Promise.all(before);
    expect(bus.pending).toBe(0);
  });

  it("C81 同批逐项核对投影和回执，提交后才发布，重入和普通命令仍按队列排序", async () => {
    const seen: string[] = [];
    const { bus, db, store } = setup((view, c) => {
      if (c.commandId === "b") expect(view.get("notifications", "a")).toBeTruthy();
      return out({ events: [ntf(c.commandId)] });
    }, { monotonicNow: () => 0 });
    const tx = vi.spyOn(db, "tx");
    const published: boolean[] = [];
    bus.subscribe(e => {
      seen.push(e.commandId!);
      published.push(!db.inTransaction && !!store.receipt("b"));
      if (e.commandId === "a") void bus.submit(cmd("reenter"));
    });
    const first = bus.submitReminderPrefix([reminder("a"), reminder("b"), reminder("b")]);
    const guarded = bus.submitGuarded(cmd("user"), () => !!store.receipt("b"));
    const results = await first;
    expect(results.map(o => [o.commandId, o.status, o.duplicate])).toEqual([
      ["a", "accepted", false], ["b", "accepted", false], ["b", "accepted", true],
    ]);
    expect((await guarded).status).toBe("accepted");
    await bus.idle();
    expect(tx).toHaveBeenCalledTimes(3);
    expect(seen).toEqual(["a", "b", "user", "reenter"]);
    expect(published).toEqual([true, true, true, true]);
  });
  it("C82 中段失败整批回滚，无幽灵事件，隔离首项后重送", async () => {
    let once = true;
    const { bus, store, errors } = setup((_view, c) => {
      if (c.commandId === "b" && once) { once = false; throw new Error("busy"); }
      return out({ events: [ntf(c.commandId)] });
    }, { monotonicNow: () => 0 });
    const seen: string[] = [];
    bus.subscribe(e => seen.push(e.commandId!));
    const batch = [reminder("a"), reminder("b"), reminder("c")];
    expect(await bus.submitReminderPrefix(batch)).toMatchObject([{ commandId: "a", status: "accepted", sequence: 1 }]);
    expect(errors).toHaveLength(1);
    expect(store.receipt("b")).toBeFalsy();
    expect(seen).toEqual(["a"]);
    expect((await bus.submitReminderPrefix(batch)).map(r => r.duplicate)).toEqual([true, false, false]);
    expect(seen).toEqual(["a", "b", "c"]);
  });
  it("C83 限制数量、来源、规则和时间片，不接收混合用户操作", async () => {
    let time = 0;
    const { bus, store } = setup((_v, c) => {
      time += 8;
      return out({ events: [ntf(c.commandId)] });
    }, { monotonicNow: () => time });
    const a = reminder("a"), b = reminder("b");
    await expect(bus.submitReminderPrefix([a, cmd("user")])).rejects.toThrow();
    await expect(bus.submitReminderPrefix([{ ...a, actor: "timer" }])).rejects.toThrow();
    await expect(bus.submitReminderPrefix([{ ...a, body: { type: "watchdog.fire",
      payload: { rule: "stopping_timeout", objectId: "agent", version: 1, repeat: null } } }])).rejects.toThrow();
    await expect(bus.submitReminderPrefix(Array<Command>(9).fill(a))).rejects.toThrow();
    expect(store.receipt("a")).toBeFalsy();
    expect(await bus.submitReminderPrefix([a, b])).toHaveLength(1);
    expect(store.receipt("b")).toBeFalsy();
    expect((await bus.submit(b)).status).toBe("accepted");
  });
});

describe("CommandBus：接受", () => {
  it("写事件、投影、回执；分配事件编号和流版本", async () => {
    const { bus, store, db, decide } = setup((_v, _c, ctx) =>
      out({
        events: [
          { type: "dot.created", payload: fx.dot({ createdAt: ctx.now }) },
          { type: "dot_session.started", payload: fx.dotSession() },
          ntf("ntf_1", { dotId: "dot_1" }),
          { type: "agent.updated", payload: fx.agent() },
        ],
        result: { dotId: "dot_1", at: ctx.now, id: ctx.newId("delivery") },
      }),
    );
    const o = await bus.submit(cmd("c1"));
    expect(o).toEqual({
      status: "accepted",
      commandId: "c1",
      sequence: 4,
      result: { dotId: "dot_1", at: "2026-11-15T00:00:01.000Z", id: "delivery_1" },
      duplicate: false,
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0]![0]).toBe(store);
    const evs = store.eventsAfter(0, 100);
    expect(evs.map((e) => [e.sequence, e.eventId, e.streamKind, e.streamId, e.streamVersion, e.commandId, e.occurredAt])).toEqual([
      [1, "event_1", "dot", "dot_1", 1, "c1", "2026-11-15T00:00:01.000Z"],
      [2, "event_2", "dot", "dot_1", 2, "c1", "2026-11-15T00:00:01.000Z"],
      [3, "event_3", "dot", "dot_1", 3, "c1", "2026-11-15T00:00:01.000Z"],
      [4, "event_4", "agent", "ag_1", 1, "c1", "2026-11-15T00:00:01.000Z"],
    ]);
    expect(store.get("dots", "dot_1")?.createdAt).toBe("2026-11-15T00:00:01.000Z");
    expect(store.get("agents", "ag_1")?.id).toBe("ag_1");
    expect(store.receipt("c1")).toEqual({
      commandId: "c1",
      commandType: "notification.read",
      status: "accepted",
      resultSequence: 4,
      result: { dotId: "dot_1", at: "2026-11-15T00:00:01.000Z", id: "delivery_1" },
      error: null,
    });
    expect(db.get("SELECT accepted_at FROM command_receipts")).toEqual({ accepted_at: "2026-11-15T00:00:01.000Z" });

    // 第二条命令接着同一个流的版本
    decide.mockImplementation(() => out({ events: [{ type: "dot.updated", payload: fx.dot({ status: "running" }) }] }));
    const o2 = await bus.submit(cmd("c2"));
    expect(o2).toMatchObject({ status: "accepted", sequence: 5, result: null });
    expect(store.eventsAfter(4, 10)[0]).toMatchObject({ streamKind: "dot", streamId: "dot_1", streamVersion: 4, eventId: "event_5" });
  });

  it("同一编号再来：直接返回原结果，不再执行", async () => {
    const { bus, decide } = setup(() => out({ events: [ntf("ntf_1")], result: { x: 1 } }));
    const a = await bus.submit(cmd("c1"));
    const b = await bus.submit(cmd("c1", "ntf_other"));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(b).toEqual({ ...a, duplicate: true });
  });

  it("没有事件的接受视为内部错误", async () => {
    const { bus, store } = setup(() => out({}));
    const o = await bus.submit(cmd("c1"));
    expect(o).toMatchObject({ status: "rejected", code: "internal" });
    expect(store.receipt("c1")).toBeNull();
  });
});

describe("CommandBus：拒绝和出错", () => {
  it("CommandRejected：只写回执，不产生事件；重复提交返回原来的拒绝", async () => {
    const { bus, store, decide, db } = setup(() => {
      throw new CommandRejected("invalid_state", "Agent 不在运行", { status: "stopped" });
    });
    const o = await bus.submit(cmd("c1"));
    expect(o).toEqual({ status: "rejected", commandId: "c1", code: "invalid_state", message: "Agent 不在运行", duplicate: false });
    expect(store.lastSequence()).toBe(0);
    const r = store.receipt("c1");
    expect(r).toMatchObject({ status: "rejected", resultSequence: null, result: null });
    expect(JSON.parse(r!.error!)).toEqual({ code: "invalid_state", message: "Agent 不在运行", details: { status: "stopped" } });
    expect(db.get("SELECT result_json FROM command_receipts")).toEqual({ result_json: null });
    const again = await bus.submit(cmd("c1"));
    expect(again).toEqual({ ...o, duplicate: true });
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("其他异常：整体回滚、不写回执，重试可以成功", async () => {
    let fail = true;
    const { bus, store, errors } = setup(() => {
      if (fail) throw new Error("bug");
      return out({ events: [ntf("ntf_1")] });
    });
    const o = await bus.submit(cmd("c1"));
    expect(o).toEqual({ status: "rejected", commandId: "c1", code: "internal", message: "bug", duplicate: false });
    expect(store.receipt("c1")).toBeNull();
    expect(errors.length).toBe(1);
    fail = false;
    expect(await bus.submit(cmd("c1"))).toMatchObject({ status: "accepted", sequence: 1, duplicate: false });
  });

  it("写到一半失败（唯一约束）：事件、投影、动作都回滚", async () => {
    const { bus, store, db } = setup(() =>
      out({
        events: [
          { type: "project.created", payload: fx.project({ id: "prj_1", rootPath: "/same" }) },
          { type: "project.created", payload: fx.project({ id: "prj_2", rootPath: "/same" }) },
        ],
        effects: [{ effectId: "eff_1", body: { type: "dot.wake", payload: { dotId: "dot_1" } }, queueKey: "dot:dot_1", availableAt: "T" }],
      }),
    );
    const o = await bus.submit(cmd("c1"));
    expect(o).toMatchObject({ status: "rejected", code: "internal" });
    expect(store.lastSequence()).toBe(0);
    expect(store.find("projects", {})).toEqual([]);
    expect(db.all("SELECT * FROM effects")).toEqual([]);
    expect(db.all("SELECT * FROM projection_meta")).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it("不合法的事件：内部错误", async () => {
    const { bus, store } = setup(() => out({ events: [{ type: "dot.updated", payload: { id: "dot_1" } } as unknown as EventBody] }));
    const o = await bus.submit(cmd("c1"));
    expect(o).toMatchObject({ status: "rejected", code: "internal" });
    expect((o as { message: string }).message).toMatch(/不合法/);
    expect(store.lastSequence()).toBe(0);
  });

  it("不合法的命令：bad_request，不写回执，不调 decide", async () => {
    const { bus, store, decide } = setup(() => out({ events: [ntf("ntf_1")] }));
    const o = await bus.submit({ commandId: "c1", actor: "user", issuedAt: "x", body: { type: "nope", payload: {} } } as unknown as Command);
    expect(o).toMatchObject({ status: "rejected", commandId: "c1", code: "bad_request", duplicate: false });
    const o2 = await bus.submit(null as unknown as Command);
    expect(o2).toMatchObject({ status: "rejected", commandId: "", code: "bad_request" });
    expect(store.receipt("c1")).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });
});

describe("CommandBus：串行和发布顺序", () => {
  it("全局串行：后一条命令看到前一条的结果", async () => {
    const seen: number[] = [];
    const { bus } = setup((view, c) => {
      seen.push(view.lastSequence());
      const id = (c.body.payload as { notificationId: string }).notificationId;
      return out({ events: [ntf(id), ntf(`${id}_b`)] });
    });
    const outs = await Promise.all([bus.submit(cmd("a", "n1")), bus.submit(cmd("b", "n2")), bus.submit(cmd("c", "n3"))]);
    expect(seen).toEqual([0, 2, 4]);
    expect(outs.map((o) => (o.status === "accepted" ? o.sequence : -1))).toEqual([2, 4, 6]);
  });

  it("提交后按序号发布；监听器里提交的命令排在后面；监听器出错互不影响", async () => {
    const { bus, errors } = setup((_v, c) => {
      const id = (c.body.payload as { notificationId: string }).notificationId;
      return out({ events: [ntf(id), ntf(`${id}_2`), ntf(`${id}_3`)] });
    });
    const got: number[] = [];
    const nested: Promise<unknown>[] = [];
    bus.subscribe(() => {
      throw new Error("bad listener");
    });
    bus.subscribe((e) => {
      got.push(e.sequence);
      if (e.sequence === 1) nested.push(bus.submit(cmd("nested", "n9")));
    });
    const late: StoredEvent[] = [];
    const off = bus.subscribe((e) => {
      late.push(e);
      if (e.sequence === 3) off();
    });
    await bus.submit(cmd("first", "n1"));
    await Promise.all(nested);
    expect(got).toEqual([1, 2, 3, 4, 5, 6]);
    expect(late.map((e) => e.sequence)).toEqual([1, 2, 3]);
    expect(errors.length).toBe(6);
  });

  it("发布在提交之后：监听器里读得到这条事件和回执", async () => {
    const { bus, store } = setup(() => out({ events: [ntf("ntf_1")] }));
    const seen: unknown[] = [];
    bus.subscribe((e) => seen.push([store.lastSequence(), store.receipt("c1")?.status, e.body.type]));
    await bus.submit(cmd("c1"));
    expect(seen).toEqual([[1, "accepted", "notification.updated"]]);
  });

  it("onCommitted 在发布之后调用，带上动作和事件；出错不影响结果", async () => {
    const order: string[] = [];
    const infos: CommittedInfo[] = [];
    const { bus, errors } = setup(
      () =>
        out({
          events: [ntf("ntf_1")],
          effects: [{ effectId: "eff_1", body: { type: "dot.wake", payload: { dotId: "dot_1" } }, queueKey: "dot:dot_1", availableAt: "A" }],
          cancelEffectIds: ["eff_x"],
          stopRequestedEffectIds: ["eff_y"],
        }),
      {
        onCommitted: (info) => {
          order.push("committed");
          infos.push(info);
          throw new Error("executor down");
        },
      },
    );
    bus.subscribe(() => order.push("event"));
    const o = await bus.submit(cmd("c1"));
    expect(o.status).toBe("accepted");
    expect(order).toEqual(["event", "committed"]);
    expect(infos[0]).toMatchObject({ commandId: "c1", cancelEffectIds: ["eff_x"], stopRequestedEffectIds: ["eff_y"] });
    expect(infos[0]!.effects.map((e) => e.effectId)).toEqual(["eff_1"]);
    expect(infos[0]!.events.map((e) => e.sequence)).toEqual([1]);
    expect(errors.length).toBe(1);
  });

  it("一批命令处理完一定条数后让出事件循环", async () => {
    const deferred: (() => void)[] = [];
    const { bus } = setup(
      (_v, c) => out({ events: [ntf((c.body.payload as { notificationId: string }).notificationId)] }),
      { batchSize: 2, monotonicNow: () => 0, defer: (fn) => deferred.push(fn) },
    );
    const ps = [1, 2, 3, 4, 5].map((i) => bus.submit(cmd(`c${i}`, `n${i}`)));
    await Promise.resolve();
    expect(bus.pending).toBe(3);
    expect(deferred.length).toBe(1);
    deferred.shift()!();
    expect(bus.pending).toBe(1);
    deferred.shift()!();
    expect(bus.pending).toBe(0);
    const outs = await Promise.all(ps);
    expect(outs.map((o) => o.status)).toEqual(["accepted", "accepted", "accepted", "accepted", "accepted"]);
  });

  it("计入提交后通知的耗时，跨批保持顺序、出队复核和空闲等待", async () => {
    let ms = 0;
    let authorized = true;
    const deferred: (() => void)[] = [];
    const seen: unknown[] = [];
    const { bus, db, store } = setup(
      (_v, c) => {
        ms += 3;
        return out({ events: [ntf(c.commandId)] });
      },
      {
        monotonicNow: () => ms,
        defer: (fn) => deferred.push(fn),
        onCommitted: ({ commandId }) => {
          seen.push(commandId);
          ms += 1;
        },
      },
    );
    const nested: Promise<unknown>[] = [];
    bus.subscribe((e) => {
      seen.push([e.commandId, db.inTransaction, store.lastSequence()]);
      if (e.commandId === "a") nested.push(bus.submit(cmd("nested")));
    });
    const jobs = [
      bus.submit(cmd("a")), bus.submit(cmd("b")),
      bus.submitGuarded(cmd("a"), () => authorized), // 再读 a 的回执也要复核
      bus.submit(cmd("c")), bus.submit(cmd("d")),
    ];
    let idle = false;
    const done = bus.idle().then(() => { idle = true; });
    await Promise.resolve();
    expect(seen).toEqual([["a", false, 1], "a", ["b", false, 2], "b"]);
    expect(bus.pending).toBe(4);
    expect(deferred).toHaveLength(1);
    expect(idle).toBe(false);

    authorized = false;
    ms += 100; // 让出期间经过的时间不占下一批预算
    deferred.shift()!();
    await expect(jobs[2]).resolves.toMatchObject({ status: "rejected", code: "forbidden", duplicate: false });
    expect(seen.slice(4)).toEqual([["c", false, 3], "c", ["d", false, 4], "d"]);
    expect(bus.pending).toBe(1);
    expect(deferred).toHaveLength(1);
    expect(idle).toBe(false);

    deferred.shift()!();
    await Promise.all([...jobs, ...nested, done]);
    expect(seen.slice(8)).toEqual([["nested", false, 5], "nested"]);
    expect(idle).toBe(true);
    expect(bus.pending).toBe(0);
    expect(deferred).toHaveLength(0);
  });

  it("汇报消费者可跨时间片等固定回调边界，重入的终态不延长等待", async () => {
    let ms = 0;
    const deferred: (() => void)[] = [];
    const { bus, store } = setup((_v, c) => {
      ms += 50;
      return out({ events: [ntf(c.commandId)] });
    }, { monotonicNow: () => ms, defer: (fn) => deferred.push(fn) });
    const published: number[] = [];
    const nested: Promise<unknown>[] = [];
    let taken = 0;
    bus.subscribe((e) => {
      published.push(store.lastSequence());
      if (e.commandId === "a") {
        void bus.pendingCallbacksSettled()!.then(() => { taken = published.length; });
        nested.push(bus.submit(terminal("c")));
      }
    });
    const jobs = [bus.submit(terminal("a")), bus.submit(terminal("b"))];
    await Promise.resolve(); // 总线出队
    expect(taken).toBe(0);
    expect(published).toEqual([1]);
    expect(bus.pending).toBe(2);
    expect(deferred).toHaveLength(1);
    deferred.shift()!();
    await Promise.resolve(); // 固定边界完成，消费者读取两条；重入仍在下一批
    expect(taken).toBe(2);
    expect(published).toEqual([1, 2]);
    expect(bus.pending).toBe(1);
    deferred.shift()!();
    await Promise.all([...jobs, ...nested]);
    expect(published).toEqual([1, 2, 3]);
  });

  it.each([1, 4, 64])("所有来源均遵守时间预算，条数上限 %i", async (batchSize) => {
    let ms = 0;
    const deferred: (() => void)[] = [];
    const { bus, store } = setup((_v, c) => {
      ms += 50;
      return out({ events: [ntf(c.commandId)] });
    }, { batchSize, monotonicNow: () => ms, defer: (fn) => deferred.push(fn) });
    const jobs = [
      bus.submit(terminal("a")), bus.submit({ ...cmd("b"), actor: "dot" }),
      bus.submit({ ...cmd("c"), actor: "runtime" }), bus.submit({ ...cmd("d"), actor: "executor" }),
      bus.submit(terminal("e")), bus.submit(cmd("user")), bus.submit(terminal("f")),
      bus.submit({ ...cmd("client"), actor: "client" }), bus.submit(terminal("g")),
      bus.submitGuarded(terminal("guarded"), () => true), bus.submit(terminal("h")),
    ];
    const ends: number[] = [];
    await Promise.resolve();
    while (deferred.length && ends.length < jobs.length) {
      ends.push(store.lastSequence());
      deferred.shift()!();
    }
    ends.push(store.lastSequence());
    expect(ends).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect((await Promise.all(jobs)).every((o) => o.status === "accepted")).toBe(true);
  });

  it.each(["user", "client", "guarded"])("固定回调边界在 %s 前截断，不等待其后的回调", async (kind) => {
    const deferred: (() => void)[] = [];
    const { bus, store } = setup((_v, c) => out({ events: [ntf(c.commandId)] }), {
      batchSize: 1, defer: (fn) => deferred.push(fn),
    });
    const first = bus.submit(terminal("a"));
    const boundary = bus.pendingCallbacksSettled()!;
    const next = kind === "guarded" ? bus.submitGuarded(terminal("protected"), () => false) :
      bus.submit({ ...cmd("protected"), actor: kind as "user" | "client" });
    const later = bus.submit(terminal("later"));
    // 本次快照已经固定为 a；另一次取快照也必须停在 protected 前面。
    const second = bus.pendingCallbacksSettled()!;
    await Promise.resolve();
    await Promise.all([first, boundary, second]);
    expect(store.lastSequence()).toBe(1);
    expect(bus.pendingCallbacksSettled()).toBeNull();
    deferred.shift()!();
    deferred.shift()!();
    await Promise.all([next, later]);
  });

  it("混合内部回调跨越四条窗口，拒绝、重复及格式错误都能完成固定边界，最多等 64 条", async () => {
    const deferred: (() => void)[] = [];
    const { bus, store } = setup((_v, c) => {
      if (c.commandId === "rejected") throw new CommandRejected("bad_request", "test");
      return out({ events: [ntf(c.commandId)] });
    }, { batchSize: 1, defer: (fn) => deferred.push(fn) });
    const actors = ["runtime", "dot", "adapter", "executor", "process", "timer", "watchdog", "mcp"] as const;
    const jobs = Array.from({ length: 66 }, (_, i) => bus.submit({
      ...cmd(i === 5 ? "rejected" : i === 6 ? "c0" : `c${i}`), actor: actors[i % actors.length]!,
      ...(i === 63 ? { body: { type: "invalid" } as unknown as Command["body"] } : {}),
    }));
    let settledAt = -1;
    const boundary = bus.pendingCallbacksSettled()!.then(() => { settledAt = bus.pending; });
    await Promise.resolve();
    for (let i = 1; i < 64; i++) deferred.shift()!();
    await boundary;
    expect(settledAt).toBe(2);
    expect(store.lastSequence()).toBe(61);
    deferred.shift()!();
    deferred.shift()!();
    const outcomes = await Promise.all(jobs);
    expect(outcomes[5]).toMatchObject({ status: "rejected", code: "bad_request" });
    expect(outcomes[6]).toMatchObject({ status: "accepted", duplicate: true });
    expect(outcomes[63]).toMatchObject({ status: "rejected", code: "bad_request" });
    expect(bus.pendingCallbacksSettled()).toBeNull();
  });

  it("单条慢命令超时也会完整提交，同步 defer 不丢失下一批", async () => {
    let ms = 0;
    const defer = vi.fn((fn: () => void) => fn());
    const { bus, store } = setup((_v, c) => {
      ms += 50;
      return out({ events: [ntf(c.commandId)] });
    }, { monotonicNow: () => ms, defer });
    const jobs = [bus.submit(cmd("first")), bus.submit(cmd("second"))];
    await Promise.resolve();
    expect(store.receipt("first")?.status).toBe("accepted");
    expect(store.receipt("second")).toBeNull();
    expect(bus.pending).toBe(1);
    await bus.idle();
    expect((await Promise.all(jobs)).map((o) => o.status)).toEqual(["accepted", "accepted"]);
    expect(defer).toHaveBeenCalledTimes(1);
  });
});

describe("CommandBus：动作", () => {
  it("写入新动作；取消只动 pending/running；标记已被停止", async () => {
    let step = 0;
    const { bus, store, db } = setup(() => {
      step++;
      if (step === 1) {
        return out({
          events: [ntf("ntf_1")],
          effects: [
            { effectId: "eff_1", body: { type: "agent.interrupt", payload: { agentId: "ag_1", turnId: "t1" } }, queueKey: "agent:ag_1", availableAt: "2026-11-15T00:10:00.000Z" },
            { effectId: "eff_2", body: { type: "dot.wake", payload: { dotId: "dot_1" } }, queueKey: "dot:dot_1", availableAt: "2026-11-15T00:00:01.000Z" },
            { effectId: "eff_3", body: { type: "dot.wake", payload: { dotId: "dot_2" } }, queueKey: "dot:dot_2", availableAt: "2026-11-15T00:00:01.000Z" },
            { effectId: "eff_4", body: { type: "dot.wake", payload: { dotId: "dot_3" } }, queueKey: "dot:dot_3", availableAt: "2026-11-15T00:00:01.000Z" },
          ],
        });
      }
      return out({ events: [ntf("ntf_2")], cancelEffectIds: ["eff_1", "eff_2", "eff_missing"], stopRequestedEffectIds: ["eff_3"] });
    });
    await bus.submit(cmd("c1"));
    expect(store.effects({})).toEqual([
      {
        effectId: "eff_1",
        commandId: "c1",
        queueKey: "agent:ag_1",
        body: { type: "agent.interrupt", payload: { agentId: "ag_1", turnId: "t1" } },
        status: "pending",
        attemptCount: 0,
        stopRequested: false,
        availableAt: "2026-11-15T00:10:00.000Z",
        lastError: null,
        createdAt: "2026-11-15T00:00:01.000Z",
        updatedAt: "2026-11-15T00:00:01.000Z",
        completedAt: null,
      },
      expect.objectContaining({ effectId: "eff_2" }),
      expect.objectContaining({ effectId: "eff_3" }),
      expect.objectContaining({ effectId: "eff_4" }),
    ]);
    // 执行器已经跑完 eff_2、正在跑 eff_3
    db.run("UPDATE effects SET status = 'succeeded', completed_at = 'X' WHERE effect_id = 'eff_2'");
    db.run("UPDATE effects SET status = 'running' WHERE effect_id = 'eff_3'");
    await bus.submit(cmd("c2"));
    const all = store.effects({ status: ["pending", "running", "succeeded", "failed", "cancelled"] });
    const by = Object.fromEntries(all.map((e) => [e.effectId, e]));
    expect(by.eff_1).toMatchObject({ status: "cancelled", completedAt: "2026-11-15T00:00:02.000Z", updatedAt: "2026-11-15T00:00:02.000Z" });
    expect(by.eff_2).toMatchObject({ status: "succeeded", completedAt: "X" });
    expect(by.eff_3).toMatchObject({ status: "running", stopRequested: true, updatedAt: "2026-11-15T00:00:02.000Z" });
    expect(by.eff_4).toMatchObject({ status: "pending", stopRequested: false });
  });
});

describe("CommandBus：脱敏", () => {
  it("入库和发布的都是脱敏后的事件", async () => {
    const { bus, store } = setup(() => out({ events: [ntf("ntf_1", { body: "key=sk-SECRET-1234" })] }), {
      redact: (b) => JSON.parse(JSON.stringify(b).replaceAll("sk-SECRET-1234", "‹secret:K›")) as EventBody,
    });
    const pub: StoredEvent[] = [];
    bus.subscribe((e) => pub.push(e));
    await bus.submit(cmd("c1"));
    expect(store.get("notifications", "ntf_1")?.body).toBe("key=‹secret:K›");
    expect(store.eventsAfter(0, 10)[0]!.body).toMatchObject({ payload: { body: "key=‹secret:K›" } });
    expect(pub[0]!.body).toMatchObject({ payload: { body: "key=‹secret:K›" } });
  });
});
