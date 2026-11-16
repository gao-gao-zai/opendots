// SPDX-License-Identifier: GPL-3.0-or-later
// 日花费（3.7）只读那一天的：core 的 dotCostOnDay（schedule 启动排着的信息搜集前核对）和"读出这个 Dot 的全部轮次、
// 全部信息搜集再按日期筛"（DotRuntime.costToday 的算法）结果一样，MemoryState 和 SqliteStore 也一样；
// 读的行数不随历史增长；SQLite 里三个查询都走 004 的索引，不临时排序。
import type { EventBody } from "@opendots/contracts";
import { MemoryState, dotCostOnDay, infoCostOf, localDate, type Collection, type FindOptions, type StateView } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { Projector } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { TABLES } from "./tables.ts";
import { findSql } from "./where.ts";

type View = Pick<StateView, "find">;

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-03-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (at: string) => localDate(Date.parse(at));

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup() {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const mem = new MemoryState();
  let n = 0;
  const emit = (bodies: EventBody[]) =>
    db.tx(() => {
      for (const body of bodies) {
        const e = appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: iso(START) });
        projector.apply(e);
        mem.applyEvent(body, `cmd_${n}`);
      }
    });
  return { db, store, mem, emit };
}

/** 可重现的随机数（mulberry32）。 */
function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function infoTask(id: string, dotId: string, startedAt: string | null, costUsd: number): EventBody {
  const base = fx.infoTask();
  return {
    type: "info_task.updated",
    payload: fx.infoTask({ id, dotId, status: startedAt ? "completed" : "queued", startedAt, completedAt: startedAt, usage: { ...base.usage, costUsd } }),
  };
}

/**
 * 一个 Dot 的随机历史：会话一个接一个（换会话时旧的结束、新的同时开始，最后一个还在用），轮次只在当前会话里开始，
 * 有的没记花费；信息搜集在任意时间开始，有的还没开始。
 */
function randomHistory(rand: () => number, dotId: string, hours: number): EventBody[] {
  const out: EventBody[] = [];
  const end = START + hours * HOUR;
  let t = START + Math.floor(rand() * 3 * HOUR);
  let sessions = 0;
  let turns = 0;
  while (t < end) {
    const id = `dss_${dotId}_${++sessions}`;
    const until = Math.min(t + HOUR + Math.floor(rand() * 72 * HOUR), end);
    const active = until >= end;
    out.push({ type: "dot_session.started", payload: fx.dotSession({ id, dotId, startedAt: iso(t), status: active ? "active" : "ended", endedAt: active ? null : iso(until) }) });
    for (let at = t + Math.floor(rand() * 5 * HOUR); at < until; at += 60_000 + Math.floor(rand() * 6 * HOUR)) {
      const r = rand();
      const costUsd = r < 0.2 ? null : Math.round(r * 1000) / 1000;
      out.push({ type: "dot.turn.updated", payload: fx.dotTurn({ id: `dtn_${dotId}_${++turns}`, sessionId: id, dotId, startedAt: iso(at), endedAt: iso(at + 1000), costUsd }) });
    }
    t = until;
  }
  for (let i = 0; i < hours / 6; i++) {
    const startedAt = rand() < 0.8 ? iso(START + Math.floor(rand() * hours * HOUR)) : null;
    out.push(infoTask(`inf_${dotId}_${i}`, dotId, startedAt, startedAt ? Math.round(rand() * 500) / 1000 : 0));
  }
  return out;
}

/** DotRuntime.costToday 的算法（不含在跑的这一轮手上的值）：读出这个 Dot 的全部轮次、全部信息搜集，再按本地日期筛。 */
function naive(view: View, dotId: string, day: string, skipTurnId: string | null = null): number {
  let sum = 0;
  for (const t of view.find("dotTurns", { dotId })) {
    if (t.id === skipTurnId || t.costUsd === null) continue;
    if (dayOf(t.startedAt) === day) sum += t.costUsd;
  }
  return sum + infoCostOf(view, dotId, (at) => dayOf(at) === day);
}

/** 范围内（前后各多一天）的每个本地日期。 */
function daysBetween(from: number, to: number): string[] {
  const out = new Set<string>();
  for (let t = from - DAY; t <= to + DAY; t += HOUR) out.add(localDate(t));
  return [...out];
}

/** 数一数读了多少行（总数和每种各多少）。 */
function counting(view: View): { view: View; rows: () => number; by: () => Record<string, number> } {
  const by: Record<string, number> = {};
  const find = (c: Collection, where: object, opts?: object) => {
    const out = (view.find as (c: Collection, w: object, o?: object) => unknown[])(c, where, opts);
    by[c] = (by[c] ?? 0) + out.length;
    return out;
  };
  return { view: { find } as unknown as View, rows: () => Object.values(by).reduce((a, b) => a + b, 0), by: () => ({ ...by }) };
}

describe("dotCostOnDay：和全量读取的结果一样", () => {
  it("随机的多天历史：每个 Dot、每一天，MemoryState、SqliteStore、全量读取三者一致；跳过指定的那一轮", () => {
    const { store, mem, emit } = setup();
    const rand = rng(20261116);
    const hours = 24 * 20;
    const dots = ["dot_a", "dot_b", "dot_c"];
    for (const dotId of dots) emit(randomHistory(rand, dotId, hours));
    let nonZero = 0;
    for (const dotId of [...dots, "dot_none"]) {
      for (const day of daysBetween(START, START + hours * HOUR)) {
        const want = naive(mem, dotId, day);
        expect(naive(store, dotId, day), `${dotId} ${day}`).toBeCloseTo(want, 9);
        expect(dotCostOnDay(mem, dotId, day), `${dotId} ${day}`).toBeCloseTo(want, 9);
        expect(dotCostOnDay(store, dotId, day), `${dotId} ${day}`).toBeCloseTo(want, 9);
        if (want > 0) nonZero++;
      }
    }
    expect(nonZero).toBeGreaterThan(40);
    // 跳过一轮（DotRuntime 在跑的那一轮自己另算）。
    for (const t of mem.find("dotTurns", {}).filter((x) => x.costUsd !== null).slice(0, 30)) {
      const day = dayOf(t.startedAt);
      expect(dotCostOnDay(store, t.dotId, day, { skipTurnId: t.id })).toBeCloseTo(naive(mem, t.dotId, day, t.id), 9);
      expect(dotCostOnDay(mem, t.dotId, day, { skipTurnId: t.id })).toBeCloseTo(naive(mem, t.dotId, day) - t.costUsd!, 9);
    }
  });
});

/**
 * 每天一样的历史，结尾都在 END：每天 6 轮、2 个信息搜集；dailySessions 时每天换一次会话，否则一直用同一个会话。
 * 最后一天另有一个还没开始的信息搜集。
 */
const END = Date.parse("2026-11-16T00:00:00.000Z");
function steadyHistory(dotId: string, days: number, dailySessions: boolean): EventBody[] {
  const out: EventBody[] = [];
  for (let i = 0; i < days; i++) {
    const base = END - (days - i) * DAY;
    const sid = dailySessions ? `dss_${dotId}_${i}` : `dss_${dotId}_0`;
    if (dailySessions || i === 0) {
      const last = !dailySessions || i === days - 1;
      out.push({ type: "dot_session.started", payload: fx.dotSession({ id: sid, dotId, startedAt: iso(base), status: last ? "active" : "ended", endedAt: last ? null : iso(base + DAY) }) });
    }
    for (const h of [1, 5, 9, 13, 17, 21]) {
      out.push({ type: "dot.turn.updated", payload: fx.dotTurn({ id: `dtn_${dotId}_${i}_${h}`, sessionId: sid, dotId, startedAt: iso(base + h * HOUR), costUsd: 0.01 }) });
    }
    out.push(infoTask(`inf_${dotId}_${i}_a`, dotId, iso(base + 2 * HOUR), 0.02), infoTask(`inf_${dotId}_${i}_b`, dotId, iso(base + 14 * HOUR), 0.02));
  }
  out.push(infoTask(`inf_${dotId}_queued`, dotId, null, 0));
  return out;
}

describe("dotCostOnDay：读的行数不随历史增长（审查 F2 的全表读取）", () => {
  for (const dailySessions of [true, false]) {
    it(dailySessions ? "每天换一次会话" : "一直用同一个会话", () => {
      const today = localDate(END - HOUR);
      const reads = (days: number) => {
        const { store, emit } = setup();
        emit(steadyHistory("dot_1", days, dailySessions));
        const fast = counting(store);
        const cost = dotCostOnDay(fast.view, "dot_1", today);
        const slow = counting(store);
        expect(cost).toBeCloseTo(naive(slow.view, "dot_1", today), 9);
        expect(cost).toBeGreaterThan(0);
        return { fast: fast.rows(), by: fast.by(), slow: slow.rows() };
      };
      const short = reads(40);
      const long = reads(400);
      expect(long.fast).toBe(short.fast);
      expect(long.by).toEqual(short.by);
      expect(long.fast).toBeLessThan(120);
      // 会话、信息搜集的行很大（系统提示词、工具定义、结果），每条命令都可能算一次：只取当前会话和前一个、最近几个信息搜集。
      expect(long.by.dotSessions).toBeLessThanOrEqual(2);
      expect(long.by.infoTasks).toBeLessThanOrEqual(4);
      // 对照：全量读取随历史线性增长。
      expect(long.slow).toBeGreaterThan(short.slow * 9);
    });
  }
});

describe("SQLite：三个查询走 004 的索引，不临时排序", () => {
  const plan = (db: Db, c: Collection, where: Record<string, unknown>) => {
    // 和 dotCostOnDay 发的查询一样：按开始时间从新到旧，取一批。
    const opts = { orderBy: "startedAt", desc: true, limit: 16 } as unknown as FindOptions<unknown>;
    const q = findSql(TABLES[c], where, opts);
    return db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, ...q.params).map((r) => r.detail);
  };

  it("会话按 Dot、轮次按会话、信息搜集按 Dot，都按开始时间从新到旧取", () => {
    const { db, emit } = setup();
    emit(steadyHistory("dot_1", 30, true));
    const cases: [Collection, Record<string, unknown>, string][] = [
      ["dotSessions", { dotId: "dot_1" }, "dot_sessions_by_dot"],
      ["dotTurns", { sessionId: "dss_dot_1_3" }, "dot_turns_by_session_started"],
      ["infoTasks", { dotId: "dot_1" }, "info_tasks_by_dot_started"],
    ];
    for (const [c, where, index] of cases) {
      const detail = plan(db, c, where);
      expect(detail.join(" | "), c).toContain(`USING INDEX ${index}`);
      expect(detail.join(" | "), c).not.toMatch(/TEMP B-TREE|SCAN t(?! USING)/);
    }
  });
});
