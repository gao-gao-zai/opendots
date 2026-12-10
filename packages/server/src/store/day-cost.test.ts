// SPDX-License-Identifier: GPL-3.0-or-later
// 日花费（m2-spec 3.7）只有一份算法：core 的 cost.ts（dotCostOnDay），DotRuntime.costToday 和 schedule 启动排着的信息搜集前共用。
// 这里核对：
// 0. "今天"的范围 localDayRange 和按 localDate 比较是同一个条件（几个时区、夏令时、0 点不存在的那天）。core 不依赖 Node，
//    改 process.env.TZ 的测试放在这里。
// 1. 和"读出这个 Dot 的全部轮次、全部信息搜集，再按本地日期筛"的全量算法（原来 costToday 的写法）结果一样：随机的多天历史，
//    几个时区（夏令时开始、结束，0 点不存在的那天，半小时、45 分钟的偏移），每个时区的本地 0 点前后 1 毫秒都有数据；
//    MemoryState、SqliteStore、带写入的 Draft（schedule 里用的）都比；跳过指定的那一轮。
// 2. 只求和，不读行：40 天和 400 天的历史发的查询一样（审查 F2 的全表读取）；结果全文再长，解析的次数也一样，
//    SQLite 上不解析任何一行（第三轮审查 storage-1）。
// 3. SQLite 上它实际发的两个求和查询走 (dot_id, started_at…) 索引做范围查找，不整表扫描；信息搜集那个是覆盖索引，不回表读结果。
import type { EventBody } from "@opendots/contracts";
import { Draft, MemoryState, dotCostOnDay, localDate, localDayRange, type Collection, type DayRange, type StateView } from "@opendots/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { Projector } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { TABLES } from "./tables.ts";
import { sumSql } from "./where.ts";

type View = Pick<StateView, "find" | "sum" | "get">;

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (at: string) => localDate(Date.parse(at));

const dbs: Db[] = [];
const savedTz = process.env.TZ;
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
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
        const e = appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: "2026-03-01T00:00:00.000Z" });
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

function turn(id: string, sessionId: string, dotId: string, at: number, costUsd: number | null): EventBody {
  return { type: "dot.turn.updated", payload: fx.dotTurn({ id, sessionId, dotId, startedAt: iso(at), endedAt: iso(at + 1000), costUsd }) };
}

/**
 * 一个 Dot 的随机历史：会话一个接一个（换会话时旧的结束、新的同时开始，最后一个还在用），轮次只在当前会话里开始，
 * 有的没记花费；信息搜集在任意时间开始，有的还没开始。
 */
function randomHistory(rand: () => number, dotId: string, start: number, end: number): EventBody[] {
  const out: EventBody[] = [];
  let t = start + Math.floor(rand() * 3 * HOUR);
  let sessions = 0;
  let turns = 0;
  while (t < end) {
    const id = `dss_${dotId}_${++sessions}`;
    const until = Math.min(t + HOUR + Math.floor(rand() * 72 * HOUR), end);
    const active = until >= end;
    out.push({ type: "dot_session.started", payload: fx.dotSession({ id, dotId, startedAt: iso(t), status: active ? "active" : "ended", endedAt: active ? null : iso(until) }) });
    for (let at = t + Math.floor(rand() * 5 * HOUR); at < until; at += 60_000 + Math.floor(rand() * 6 * HOUR)) {
      const r = rand();
      out.push(turn(`dtn_${dotId}_${++turns}`, id, dotId, at, r < 0.2 ? null : Math.round(r * 1000) / 1000));
    }
    t = until;
  }
  for (let i = 0; i < (end - start) / (6 * HOUR); i++) {
    const startedAt = rand() < 0.8 ? iso(start + Math.floor(rand() * (end - start))) : null;
    out.push(infoTask(`inf_${dotId}_${i}`, dotId, startedAt, startedAt ? Math.round(rand() * 500) / 1000 : 0));
  }
  return out;
}

/**
 * 全量算法（原来 DotRuntime.costToday 的写法，不含在跑的这一轮手上的值）：读出每个 Dot 的全部轮次、全部信息搜集，
 * 按 startedAt 的本地日期分到每一天。键是 `dotId 日期`。
 */
function fullByDay(view: View, dotIds: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const add = (key: string, v: number) => out.set(key, (out.get(key) ?? 0) + v);
  for (const dotId of dotIds) {
    for (const t of view.find("dotTurns", { dotId })) if (t.costUsd !== null) add(`${dotId} ${dayOf(t.startedAt)}`, t.costUsd);
    for (const t of view.find("infoTasks", { dotId })) if (t.startedAt !== null) add(`${dotId} ${dayOf(t.startedAt)}`, t.usage.costUsd);
  }
  return out;
}

/** [from, to] 里（前后各多 margin 天）每个本地日期和它的范围。 */
function localDays(from: number, to: number, margin: number): Map<string, DayRange> {
  const out = new Map<string, DayRange>();
  for (let t = from - margin * DAY; t <= to + margin * DAY; t += HOUR) out.set(localDate(t), localDayRange(t));
  return out;
}

/**
 * 时区、2026-01-01 的 getTimezoneOffset()（确认改 TZ 生效了）、历史范围里那一天不是 24 小时的本地日期（夏令时开始或结束）、
 * 那一天是从几点开始的（0 点不存在的那天不是 0）。
 * 纽约 3 月 8 日、柏林 3 月 29 日开始夏令时（23 小时），豪勋爵岛 4 月 5 日结束（半小时的夏令时，24.5 小时）；
 * 哈瓦那 3 月 8 日 0 点直接跳到 1 点（这一天没有 0 点），圣地亚哥 4 月 4 日夜里 0 点拨回 23 点（23 点那一小时过两遍，25 小时）。
 */
const ZONES: [string, number, string | null, number][] = [
  ["UTC", 0, null, 0],
  ["America/New_York", 300, "2026-03-08", 0],
  ["Europe/Berlin", -60, "2026-03-29", 0],
  ["Asia/Kathmandu", -345, null, 0],
  ["Australia/Lord_Howe", -660, "2026-04-05", 0],
  ["Pacific/Kiritimati", -840, null, 0],
  ["America/Havana", 300, "2026-03-08", 1],
  ["America/Santiago", 180, "2026-04-04", 0],
];

function useZone(tz: string, offset: number): void {
  process.env.TZ = tz;
  expect(new Date(Date.parse("2026-01-01T00:00:00.000Z")).getTimezoneOffset(), tz).toBe(offset);
}

describe("localDayRange：本地这一天换成 UTC 时间范围，和按 localDate 比较是同一个条件", () => {
  // 东西八区、整点以外的偏移、夏令时（含 0 点不存在的那天：圣保罗 2018-11-04 0 点直接跳到 1 点）。
  // 每个时区 2026-01-01T00:00Z 的 getTimezoneOffset()，用来确认改 TZ 真的生效了。
  const zones: [string, number][] = [
    ["UTC", 0],
    ["Asia/Shanghai", -480],
    ["America/New_York", 300],
    ["Asia/Kolkata", -330],
    ["Australia/Lord_Howe", -660],
    ["Pacific/Kiritimati", -840],
    ["America/Sao_Paulo", 180],
  ];
  const days = ["2026-11-15T10:00:00.000Z", "2026-03-08T07:30:00.000Z", "2026-11-01T05:59:59.999Z", "2018-11-04T03:30:00.000Z", "2026-12-31T23:59:59.999Z"];

  it.each(zones)("%s", (tz, offset) => {
    useZone(tz, offset);
    for (const day of days) {
      const ms = Date.parse(day);
      const { from, to } = localDayRange(ms);
      const today = localDate(ms);
      // 范围的两端：from 是这一天的第一毫秒，to 是下一天的第一毫秒。
      expect(localDate(Date.parse(from))).toBe(today);
      expect(localDate(Date.parse(from) - 1)).not.toBe(today);
      expect(localDate(Date.parse(to) - 1)).toBe(today);
      expect(localDate(Date.parse(to))).not.toBe(today);
      // 两端附近和这一天里的时间点：按字符串比较落在范围里，当且仅当本地日期是这一天。
      const probes = [Date.parse(from) - 1, Date.parse(from), Date.parse(from) + 1, ms, Date.parse(to) - 1, Date.parse(to), Date.parse(to) + 1];
      for (let h = -30; h <= 30; h += 7) probes.push(ms + h * 3_600_000);
      for (const p of probes) {
        const t = new Date(p).toISOString();
        expect(from <= t && t < to, `${tz} ${day} ${t}`).toBe(localDate(p) === today);
      }
    }
  });
});

describe("dotCostOnDay：和全量算法的结果一样", () => {
  it("随机的多天历史、几个时区（含夏令时、0 点不存在的那天）、本地 0 点前后：MemoryState、SqliteStore、带写入的 Draft 都和全量算法一致", () => {
    const { store, mem, emit } = setup();
    const START = Date.parse("2026-03-01T00:00:00.000Z");
    const END = START + 40 * DAY;
    const rand = rng(20261116);
    const dots = ["dot_a", "dot_b", "dot_c"];
    for (const dotId of dots) emit(randomHistory(rand, dotId, START, END));

    // 每个时区的本地 0 点（范围的两端）前 1 毫秒、正好、后 1 毫秒，都放一轮和一个信息搜集（只属于 dot_edge）。
    const bounds = new Set<number>();
    for (const [tz, offset] of ZONES) {
      useZone(tz, offset);
      for (const r of localDays(START, END, 1).values()) bounds.add(Date.parse(r.from));
    }
    const edge: EventBody[] = [{ type: "dot_session.started", payload: fx.dotSession({ id: "dss_edge", dotId: "dot_edge", startedAt: iso(START - 5 * DAY) }) }];
    let i = 0;
    for (const b of bounds) {
      for (const at of [b - 1, b, b + 1]) {
        i++;
        edge.push(turn(`dtn_edge_${i}`, "dss_edge", "dot_edge", at, (i % 7) / 100));
        if (i % 3 !== 0) edge.push(infoTask(`inf_edge_${i}`, "dot_edge", iso(at), (i % 5) / 1000));
      }
    }
    emit(edge);
    const all = [...dots, "dot_edge", "dot_none"];

    // 带写入的 Draft（schedule 里就是它；读模型在 SQLite 上的，在内存里的也比）：改过花费的轮次、挪到别的 Dot 的轮次、
    // 挪到别的日子开始的信息搜集、改回没开始的、这条命令新加的。
    const someTurns = mem.find("dotTurns", { dotId: "dot_a" }).filter((t) => t.costUsd !== null);
    const someInfos = mem.find("infoTasks", { dotId: "dot_b" }).filter((t) => t.startedAt !== null);
    const withWrites = (base: StateView) => {
      const draft = new Draft(base, { now: iso(END), newId: () => "unused" });
      draft.put("dotTurns", { ...someTurns[0]!, costUsd: 7 });
      draft.put("dotTurns", { ...someTurns[1]!, costUsd: null });
      draft.put("dotTurns", { ...someTurns[3]!, dotId: "dot_c" });
      draft.put("dotTurns", fx.dotTurn({ id: "dtn_new", sessionId: someTurns[2]!.sessionId, dotId: "dot_a", startedAt: someTurns[2]!.startedAt, costUsd: 3 }));
      draft.update("infoTasks", someInfos[0]!.id, { startedAt: iso(Date.parse(someInfos[0]!.startedAt!) + 3 * DAY) });
      draft.update("infoTasks", someInfos[1]!.id, (t) => ({ usage: { ...t.usage, costUsd: 11 } }));
      draft.update("infoTasks", someInfos[2]!.id, { startedAt: null });
      draft.put("infoTasks", fx.infoTask({ id: "inf_new", dotId: "dot_b", status: "running", startedAt: iso(START + 7 * DAY), usage: { ...fx.infoTask().usage, costUsd: 5 } }));
      return draft;
    };
    const draft = withWrites(store);
    const draftMem = withWrites(mem);

    for (const [tz, offset, dstDay, firstHour] of ZONES) {
      useZone(tz, offset);
      // 比的日子比放了数据的宽（别的时区的 0 点可能落在这个时区的前一天、后一天）：下面核对全部数据都落在这些天里。
      const days = localDays(START, END, 3);
      if (dstDay) {
        const r = days.get(dstDay)!;
        expect(Date.parse(r.to) - Date.parse(r.from), `${tz} ${dstDay}`).not.toBe(DAY);
        // 这一天从本地几点开始：0 点不存在的那天，范围从 1 点（那天最早的时刻）算起。
        expect(new Date(Date.parse(r.from)).getHours(), `${tz} ${dstDay}`).toBe(firstHour);
      }
      const want = fullByDay(mem, all);
      // 两个读模型里的数据一样（全量算法在 SQLite 上也是同样的结果）。
      const wantStore = fullByDay(store, all);
      expect([...wantStore.keys()].sort()).toEqual([...want.keys()].sort());
      for (const [k, v] of want) expect(wantStore.get(k), k).toBeCloseTo(v, 9);
      const wantDraft = fullByDay(draft, all);
      let nonZero = 0;
      let total = 0;
      let totalDraft = 0;
      for (const dotId of all) {
        for (const [day, range] of days) {
          const key = `${dotId} ${day}`;
          const label = `${tz} ${key}`;
          expect(dotCostOnDay(mem, dotId, range), `mem ${label}`).toBeCloseTo(want.get(key) ?? 0, 9);
          expect(dotCostOnDay(store, dotId, range), `store ${label}`).toBeCloseTo(want.get(key) ?? 0, 9);
          expect(dotCostOnDay(draft, dotId, range), `draft ${label}`).toBeCloseTo(wantDraft.get(key) ?? 0, 9);
          expect(dotCostOnDay(draftMem, dotId, range), `draft(mem) ${label}`).toBeCloseTo(wantDraft.get(key) ?? 0, 9);
          if ((want.get(key) ?? 0) > 0) nonZero++;
          total += want.get(key) ?? 0;
          totalDraft += wantDraft.get(key) ?? 0;
        }
      }
      // 历史都落在比过的这些天里，而且大多数日子有花费（不是一直在比 0）。
      expect(total).toBeCloseTo([...want.values()].reduce((a, b) => a + b, 0), 6);
      expect(totalDraft).toBeCloseTo([...wantDraft.values()].reduce((a, b) => a + b, 0), 6);
      expect(nonZero, tz).toBeGreaterThan(140);
    }
  });

  it("跳过指定的那一轮（DotRuntime 在跑的那一轮用手上的值另算）", () => {
    const { store, mem, emit } = setup();
    const START = Date.parse("2026-03-01T00:00:00.000Z");
    const rand = rng(7);
    for (const dotId of ["dot_a", "dot_b"]) emit(randomHistory(rand, dotId, START, START + 10 * DAY));
    const want = fullByDay(mem, ["dot_a", "dot_b"]);
    const turns = mem.find("dotTurns", {});
    expect(turns.length).toBeGreaterThan(30);
    for (const t of turns.slice(0, 60)) {
      const range = localDayRange(Date.parse(t.startedAt));
      const full = want.get(`${t.dotId} ${dayOf(t.startedAt)}`) ?? 0;
      for (const view of [mem, store, new Draft(store, { now: t.startedAt, newId: () => "unused" })]) {
        expect(dotCostOnDay(view, t.dotId, range, { skipTurnId: t.id })).toBeCloseTo(full - (t.costUsd ?? 0), 9);
        expect(dotCostOnDay(view, t.dotId, range, { skipTurnId: null })).toBeCloseTo(full, 9);
        // 别的 Dot 的轮次编号跳过了也不影响这个 Dot。
        expect(dotCostOnDay(view, t.dotId === "dot_a" ? "dot_b" : "dot_a", range, { skipTurnId: t.id })).toBeCloseTo(
          want.get(`${t.dotId === "dot_a" ? "dot_b" : "dot_a"} ${dayOf(t.startedAt)}`) ?? 0,
          9,
        );
      }
    }
  });
});

/** 记下每次读：find 查的什么、读出几行；sum 对什么求和；get 读了哪一行。 */
function recording(view: View) {
  const calls: { op: "find" | "sum" | "get"; c: Collection; where: Record<string, unknown>; field?: string; rows: number }[] = [];
  const find = (c: Collection, where: Record<string, unknown>, opts?: object) => {
    const out = (view.find as (c: Collection, w: object, o?: object) => unknown[])(c, where, opts);
    calls.push({ op: "find", c, where, rows: out.length });
    return out;
  };
  const sum = (c: Collection, field: string, where: Record<string, unknown>) => {
    calls.push({ op: "sum", c, where, field, rows: 0 });
    return (view.sum as (c: Collection, f: string, w: object) => number)(c, field, where);
  };
  const get = (c: Collection, id: string) => {
    const out = view.get(c, id);
    calls.push({ op: "get", c, where: { id }, rows: out ? 1 : 0 });
    return out;
  };
  return { view: { find, sum, get } as unknown as View, calls, rows: () => calls.reduce((a, x) => a + x.rows, 0) };
}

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
    for (const h of [1, 5, 9, 13, 17, 21]) out.push(turn(`dtn_${dotId}_${i}_${h}`, sid, dotId, base + h * HOUR, 0.01));
    out.push(infoTask(`inf_${dotId}_${i}_a`, dotId, iso(base + 2 * HOUR), 0.02), infoTask(`inf_${dotId}_${i}_b`, dotId, iso(base + 14 * HOUR), 0.02));
  }
  out.push(infoTask(`inf_${dotId}_queued`, dotId, null, 0));
  return out;
}

describe("dotCostOnDay：只求和，不随历史增长（审查 F2 的全表读取）", () => {
  for (const dailySessions of [true, false]) {
    it(dailySessions ? "每天换一次会话" : "一直用同一个会话", () => {
      process.env.TZ = "UTC";
      const today = localDayRange(END - HOUR);
      const reads = (days: number) => {
        const { store, emit } = setup();
        emit(steadyHistory("dot_1", days, dailySessions));
        emit(steadyHistory("dot_2", days, dailySessions));
        const fast = recording(store);
        const cost = dotCostOnDay(fast.view, "dot_1", today);
        const slow = recording(store);
        expect(cost).toBeCloseTo(fullByDay(slow.view, ["dot_1"]).get(`dot_1 ${localDate(END - HOUR)}`)!, 9);
        expect(cost).toBeCloseTo(0.1, 9);
        return { fast: fast.calls.map((x) => [x.op, x.c, x.field, x.where]), rows: fast.rows(), slow: slow.rows() };
      };
      const short = reads(40);
      const long = reads(400);
      // 只对那一天开始的轮次、信息搜集、Agent 的轮次（m5-spec 6.3）各求一次和，一行都不读出来；不读会话，不读别的 Dot、别的日子的。
      const range = { gte: today.from, lt: today.to };
      expect(short.fast).toEqual([
        ["sum", "dotTurns", "costUsd", { dotId: "dot_1", startedAt: range }],
        ["sum", "infoTasks", "usage.costUsd", { dotId: "dot_1", startedAt: range }],
        ["sum", "agentTurns", "spend.costUsd", { dotId: "dot_1", startedAt: range }],
        ["sum", "requests", "autoReview.usage.costUsd", { dotId: "dot_1", "autoReview.startedAt": range }],
      ]);
      expect(short.rows).toBe(0);
      expect(long.fast).toEqual(short.fast);
      expect(long.rows).toBe(0);
      // 对照：全量读取随历史线性增长。
      expect(long.slow).toBeGreaterThan(short.slow * 9);
    });
  }
});

/** 一个已完成的信息搜集，结果全文有 chars 字。 */
function bigInfo(id: string, dotId: string, startedAt: string, costUsd: number, chars: number): EventBody {
  const base = fx.infoTask();
  const result = { summary: "结".repeat(chars), findings: [], sources: [], gaps: [], submitted: true, truncated: false };
  return { type: "info_task.updated", payload: fx.infoTask({ id, dotId, status: "completed", startedAt, completedAt: startedAt, result, usage: { ...base.usage, costUsd } }) };
}

describe("dotCostOnDay：结果全文再长也不读、不解析（第三轮审查 storage-1）", () => {
  it("今天 20 个已完成的信息搜集，结果 1 字和 15 万字：SQLite 上不解析任何一行；跳过的那一轮只读它一行；带写入的草稿只多读写过的那一行", () => {
    process.env.TZ = "UTC";
    const today = localDayRange(END - HOUR);
    const run = (chars: number) => {
      const { store, emit } = setup();
      emit([{ type: "dot_session.started", payload: fx.dotSession({ id: "dss_1", dotId: "dot_1", startedAt: iso(END - 2 * DAY) }) }]);
      const events: EventBody[] = [];
      for (let i = 0; i < 50; i++) events.push(turn(`dtn_${i}`, "dss_1", "dot_1", END - DAY + i * 60_000, 0.01));
      for (let i = 0; i < 20; i++) events.push(bigInfo(`inf_${i}`, "dot_1", iso(END - DAY + i * 60_000), 0.02, chars));
      // 昨天的、别的 Dot 的也有长结果：同样不读。
      for (let i = 0; i < 5; i++) events.push(bigInfo(`inf_old_${i}`, "dot_1", iso(END - 2 * DAY + i * 60_000), 7, chars));
      for (let i = 0; i < 5; i++) events.push(bigInfo(`inf_other_${i}`, "dot_2", iso(END - DAY + i * 60_000), 7, chars));
      emit(events);
      const parse = vi.spyOn(JSON, "parse");
      try {
        const plain = dotCostOnDay(store, "dot_1", today);
        const plainParses = parse.mock.calls.length;
        const skipped = dotCostOnDay(store, "dot_1", today, { skipTurnId: "dtn_3" });
        const skipParses = parse.mock.calls.length - plainParses;
        // schedule 里的草稿：这条命令改了一个信息搜集的用量（读模型里那一版也要读出来减掉）。
        const draft = new Draft(store, { now: iso(END - HOUR), newId: () => "unused" });
        draft.update("infoTasks", "inf_4", (t) => ({ usage: { ...t.usage, costUsd: 1 } }));
        const before = parse.mock.calls.length;
        const drafted = dotCostOnDay(draft, "dot_1", today);
        const draftParses = parse.mock.calls.length - before;
        return { plain, plainParses, skipped, skipParses, drafted, draftParses };
      } finally {
        parse.mockRestore();
      }
    };
    const small = run(1);
    const big = run(150_000);
    for (const r of [small, big]) {
      expect(r.plain).toBeCloseTo(50 * 0.01 + 20 * 0.02, 9);
      expect(r.skipped).toBeCloseTo(49 * 0.01 + 20 * 0.02, 9);
      expect(r.drafted).toBeCloseTo(50 * 0.01 + 19 * 0.02 + 1, 9);
      expect(r.plainParses).toBe(0);
      expect(r.skipParses).toBe(1);
      expect(r.draftParses).toBe(1);
    }
  });
});

describe("SQLite：dotCostOnDay 实际发的求和查询走索引", () => {
  it("今天的轮次走 dot_turns_by_dot、今天的信息搜集走 info_tasks_by_dot_started（覆盖索引，不回表读结果），都是范围查找，不整表扫描", () => {
    const { db, store, emit } = setup();
    emit(steadyHistory("dot_1", 30, true));
    const rec = recording(store);
    dotCostOnDay(rec.view, "dot_1", localDayRange(END - HOUR), { skipTurnId: "dtn_x" });
    const sums = rec.calls.filter((x) => x.op === "sum");
    expect(sums.map((x) => x.c)).toEqual(["dotTurns", "infoTasks", "agentTurns", "requests"]);
    const index: Partial<Record<Collection, string>> = {
      dotTurns: "INDEX dot_turns_by_dot",
      infoTasks: "COVERING INDEX info_tasks_by_dot_started",
      agentTurns: "COVERING INDEX agent_turns_by_dot_started",
      requests: "COVERING INDEX requests_review_by_dot_started",
    };
    for (const x of sums) {
      const q = sumSql(TABLES[x.c], x.field!, x.where);
      const plan = db
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, ...q.params)
        .map((r) => r.detail)
        .join(" | ");
      if (x.c === "requests") expect(plan).toMatch(/^SEARCH t USING (?:COVERING )?INDEX requests_review_by_dot_started \(dot_id=\? AND <expr>>\? AND <expr><\?\)$/);
      else expect(plan, x.c).toMatch(new RegExp(`^SEARCH t USING ${index[x.c]} \\(dot_id=\\? AND started_at>\\? AND started_at<\\?\\)$`));
      expect(plan, x.c).not.toMatch(/SCAN t\b/);
    }
    // 两个花费都从单独的列取，不 json_extract 整个 payload。
    expect(sumSql(TABLES.infoTasks, "usage.costUsd", { dotId: "dot_1" }).sql).toBe("SELECT TOTAL(t.cost_usd) AS s FROM info_tasks t WHERE t.dot_id = ?");
    expect(sumSql(TABLES.dotTurns, "costUsd", { dotId: "dot_1" }).sql).toBe("SELECT TOTAL(t.cost_usd) AS s FROM dot_turns t WHERE t.dot_id = ?");
  });
});
