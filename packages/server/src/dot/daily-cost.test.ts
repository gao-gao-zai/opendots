// SPDX-License-Identifier: GPL-3.0-or-later
// 日花费只看今天的（m2-spec 3.7、D-03）：costToday 按本地 0 点到次日 0 点的时间范围查 Dot 轮次和信息搜集（localDayRange），
// 走 (dot_id, started_at) 索引；同一个 tick 里的多次信息搜集用量更新只算一次。假模型 + 假宿主，不调用真实模型，不联网。
import { afterEach, describe, expect, test, vi } from "vitest";
import type { InfoTask } from "@opendots/contracts";
import { fx } from "../store/fixtures.ts";
import { localDate, localDayRange } from "./batch.ts";
import { addInfoTask } from "./testing/e2-fixtures.ts";
import { createDotEnv, type DotEnv } from "./testing/faux.ts";

const envs: DotEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) {
    expect(env.host.internalErrors).toEqual([]);
    expect(env.effectErrors).toEqual([]);
    await env.manager.stop();
  }
});

async function setup(): Promise<DotEnv> {
  const env = await createDotEnv();
  envs.push(env);
  return env;
}

const usage = (costUsd: number): InfoTask["usage"] => ({ modelRequests: 1, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd });

describe("localDayRange：本地这一天换成 UTC 时间范围，和按 localDate 比较是同一个条件", () => {
  const saved = process.env.TZ;
  afterEach(() => {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  });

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

  test.each(zones)("%s", (tz, offset) => {
    process.env.TZ = tz;
    expect(new Date(Date.parse("2026-01-01T00:00:00.000Z")).getTimezoneOffset()).toBe(offset);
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

describe("日花费只算今天开始的（m2-spec 3.7）", () => {
  test("昨天的 Dot 轮次和信息搜集不算；今天开始的（在跑的也算）算", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    const today = localDayRange(env.host.clock.nowMs());
    const yesterday = new Date(Date.parse(today.from) - 3_600_000).toISOString();
    const tomorrow = new Date(Date.parse(today.to) + 3_600_000).toISOString();
    const sessionId = env.host.dot(env.dotId).currentSessionId!;
    env.host.mutate((d) => {
      d.put("dotTurns", fx.dotTurn({ id: "dtn_old", sessionId, dotId: env.dotId, startedAt: yesterday, endedAt: yesterday, costUsd: 5 }));
      d.put("dotTurns", fx.dotTurn({ id: "dtn_edge", sessionId, dotId: env.dotId, startedAt: today.to, endedAt: today.to, costUsd: 5 }));
    });
    addInfoTask(env.host, { id: "it_old", dotId: env.dotId, status: "completed", startedAt: yesterday, completedAt: yesterday, usage: usage(5) });
    addInfoTask(env.host, { id: "it_late", dotId: env.dotId, status: "completed", startedAt: tomorrow, completedAt: tomorrow, usage: usage(5) });
    addInfoTask(env.host, { id: "it_now", dotId: env.dotId, status: "running", completedAt: null, startedAt: today.from, usage: usage(0.4) });
    await env.idle();
    env.host.mutate((d) => d.update("infoTasks", "it_now", { usage: usage(0.5) }));
    await env.idle();
    expect(env.host.commandsOf("dot.pause")).toHaveLength(0);
    expect(env.host.dot(env.dotId).status).toBe("idle");
    // 今天的那一个在跑的到了上限：暂停。
    env.host.mutate((d) => d.update("infoTasks", "it_now", { usage: usage(1.2) }));
    await env.idle();
    expect(env.host.commandsOf("dot.pause")).toHaveLength(1);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  });

  test("检查只读出今天开始的行：以前的几百条轮次和信息搜集一条都不读出来（不随历史变慢）", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 100 } }));
    const today = localDayRange(env.host.clock.nowMs());
    const sessionId = env.host.dot(env.dotId).currentSessionId!;
    const OLD = 300;
    env.host.mutate((d) => {
      for (let i = 0; i < OLD; i++) {
        const at = new Date(Date.parse(today.from) - (i + 1) * 3_600_000).toISOString();
        d.put("dotTurns", fx.dotTurn({ id: `dtn_h${i}`, sessionId, dotId: env.dotId, startedAt: at, endedAt: at, costUsd: 0.01 }));
      }
      d.put("dotTurns", fx.dotTurn({ id: "dtn_today", sessionId, dotId: env.dotId, startedAt: today.from, endedAt: today.from, costUsd: 0.5 }));
    });
    for (let i = 0; i < OLD; i++) {
      const at = new Date(Date.parse(today.from) - (i + 1) * 3_600_000).toISOString();
      addInfoTask(env.host, { id: `it_h${i}`, dotId: env.dotId, status: "completed", startedAt: at, completedAt: at, usage: usage(0.01) });
    }
    addInfoTask(env.host, { id: "it_today", dotId: env.dotId, status: "running", completedAt: null, startedAt: today.from, usage: usage(0.1) });
    await env.idle();

    const find = vi.spyOn(env.host.store, "find");
    env.host.mutate((d) => d.update("infoTasks", "it_today", { usage: usage(0.2) }));
    await env.idle();
    const costCalls = find.mock.calls
      .map((args, i) => ({ c: args[0], where: args[1] as { startedAt?: unknown }, rows: find.mock.results[i]!.value as { id: string }[] }))
      .filter((x) => (x.c === "dotTurns" || x.c === "infoTasks") && x.where.startedAt !== undefined);
    // 确实查了今天的轮次和今天的信息搜集，各读出今天的那一条。
    expect(costCalls.map((x) => [x.c, x.rows.map((r) => r.id)])).toEqual([
      ["dotTurns", ["dtn_today"]],
      ["infoTasks", ["it_today"]],
    ]);
    // 这段时间里任何查询都没把以前的轮次、信息搜集读出来。
    const read = find.mock.results.flatMap((r) => (r.value as { id?: string }[]).map((x) => x.id ?? ""));
    expect(read.filter((id) => id.startsWith("dtn_h") || id.startsWith("it_h"))).toEqual([]);
    expect(env.host.commandsOf("dot.pause")).toHaveLength(0);
    find.mockRestore();
  });

  test("同一个 tick 里的多次用量更新合并成一次检查，查的是最新的用量", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    const startedAt = new Date(env.host.clock.nowMs()).toISOString();
    addInfoTask(env.host, { id: "it_1", dotId: env.dotId, status: "running", completedAt: null, startedAt, usage: usage(0.1) });
    addInfoTask(env.host, { id: "it_2", dotId: env.dotId, status: "running", completedAt: null, startedAt, usage: usage(0.1) });
    await env.idle();
    const find = vi.spyOn(env.host.store, "find");
    const costChecks = () => find.mock.calls.filter(([c, w]) => c === "dotTurns" && (w as { startedAt?: unknown }).startedAt !== undefined).length;

    // 两个任务轮流报用量，同步连着来（命令总线一次处理一串命令）：只算一次今天的花费，没到上限。
    for (const cost of [0.2, 0.3, 0.35, 0.4]) {
      env.host.mutate((d) => d.update("infoTasks", "it_1", { usage: usage(cost) }));
      env.host.mutate((d) => d.update("infoTasks", "it_2", { usage: usage(cost) }));
    }
    expect(costChecks()).toBe(0);
    await env.idle();
    expect(costChecks()).toBe(1);
    expect(env.host.commandsOf("dot.pause")).toHaveLength(0);

    // 下一个 tick 又来一串，最后一次让合计过了上限：仍只算一次，按最新的用量暂停，只提交一次。
    for (const cost of [0.45, 0.5, 0.55]) {
      env.host.mutate((d) => d.update("infoTasks", "it_1", { usage: usage(cost) }));
      env.host.mutate((d) => d.update("infoTasks", "it_2", { usage: usage(cost) }));
    }
    await env.idle();
    expect(costChecks()).toBe(2);
    const pauses = env.host.commandsOf("dot.pause");
    expect(pauses).toHaveLength(1);
    expect(pauses[0]!.cmd.body.payload).toMatchObject({ dotId: env.dotId, reason: "daily_cost", dotTurnId: null });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    find.mockRestore();
  });
});
