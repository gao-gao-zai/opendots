// SPDX-License-Identifier: GPL-3.0-or-later
// 日花费只看今天的（m2-spec 3.7、D-03）：DotRuntime.costToday 用 core 的 dotCostOnDay，按本地 0 点到次日 0 点的时间范围
// （localDayRange）对 Dot 轮次和信息搜集的花费求和（StateView.sum，第三轮审查 storage-1），走 (dot_id, started_at) 索引，
// 一行都不读出来；同一个 tick 里的多次信息搜集用量更新只算一次。
// 假模型 + 假宿主，不调用真实模型，不联网。localDayRange 本身、dotCostOnDay 和全量算法的对照、读的行数、
// 实际查询的查询计划见 store/day-cost.test.ts。
import { afterEach, describe, expect, test, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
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

  test("检查只对今天开始的求和：以前的几百条轮次和信息搜集一条都不读出来，今天的也不读出来（不随历史变慢）", async () => {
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
    const sum = vi.spyOn(env.host.store, "sum");
    env.host.mutate((d) => d.update("infoTasks", "it_today", { usage: usage(0.2) }));
    await env.idle();
    // 今天的对话、信息搜集、Agent 和自动审核分别在数据库里求和，不读取历史行。
    const range = { gte: today.from, lt: today.to };
    expect(sum.mock.calls.map((args, i) => [...args, sum.mock.results[i]!.value])).toEqual([
      ["dotTurns", "costUsd", { dotId: env.dotId, startedAt: range }, 0.5],
      ["infoTasks", "usage.costUsd", { dotId: env.dotId, startedAt: range }, 0.2],
      ["agentTurns", "spend.costUsd", { dotId: env.dotId, startedAt: range }, 0],
      ["requests", "autoReview.usage.costUsd", { dotId: env.dotId, "autoReview.startedAt": range }, 0],
    ]);
    // 这段时间里任何查询都没把以前的轮次、信息搜集读出来，也没按开始时间读行。
    const read = find.mock.results.flatMap((r) => (r.value as { id?: string }[]).map((x) => x.id ?? ""));
    expect(read.filter((id) => id.startsWith("dtn_") || id.startsWith("it_h"))).toEqual([]);
    expect(find.mock.calls.filter(([, w]) => (w as { startedAt?: unknown }).startedAt !== undefined)).toEqual([]);
    expect(env.host.commandsOf("dot.pause")).toHaveLength(0);
    find.mockRestore();
    sum.mockRestore();
  });

  test("同一个 tick 里的多次用量更新合并成一次检查，查的是最新的用量", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    const startedAt = new Date(env.host.clock.nowMs()).toISOString();
    addInfoTask(env.host, { id: "it_1", dotId: env.dotId, status: "running", completedAt: null, startedAt, usage: usage(0.1) });
    addInfoTask(env.host, { id: "it_2", dotId: env.dotId, status: "running", completedAt: null, startedAt, usage: usage(0.1) });
    await env.idle();
    const sum = vi.spyOn(env.host.store, "sum");
    const costChecks = () => sum.mock.calls.filter(([c]) => c === "dotTurns").length;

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
    sum.mockRestore();
  });
});

describe("日花费上限挡住排着的信息搜集时，Dot 也暂停（m2-spec 3.7，第三轮审查 core-cap-1）", () => {
  // schedule 的 dailyCostCap 不启动今天已经到上限的 Dot 排着的信息搜集。挡住了就要暂停（core 的 dot.pause 写
  // dot_auto_paused 通知你），不能一声不响地一直排着。整条链路（真的 core、通知、重启）见 testkit 的 s67。
  const PRICEY = [{ id: "pricey", cost: { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 }, contextWindow: 128000 }];
  const queued = (env: DotEnv, id: string) => addInfoTask(env.host, { id, dotId: env.dotId, status: "queued", startedAt: null, completedAt: null, usage: usage(0) });
  /** 不经任何检查记下这个 Dot 今天花了 costUsd（只写 dot.turn.updated，manager 不因它查日花费）。 */
  const spentToday = (env: DotEnv, id: string, costUsd: number) => {
    const at = new Date(env.host.clock.nowMs()).toISOString();
    env.host.mutate((d) => d.put("dotTurns", fx.dotTurn({ id, sessionId: env.sessionId(), dotId: env.dotId, startedAt: at, endedAt: at, costUsd })));
  };
  const pauses = (env: DotEnv) => env.host.commandsOf("dot.pause").map((p) => p.cmd.body.payload);

  test("这一轮自己花到了上限、没再发请求就结束了，还有排着的信息搜集：抽水结束时暂停", async () => {
    const env = await createDotEnv({ models: PRICEY });
    envs.push(env);
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 0.5 } }));
    queued(env, "it_q");
    await env.idle();
    env.faux.setResponses([fauxAssistantMessage("好的")]);
    env.send("开始");
    await env.idle();
    // 只发了一次请求（发之前还没到上限），这一轮的花费过了上限。
    expect(env.faux.state.callCount).toBe(1);
    expect(env.host.state.find("dotTurns", { dotId: env.dotId })[0]!.costUsd).toBeGreaterThanOrEqual(0.5);
    expect(pauses(env)).toEqual([{ dotId: env.dotId, reason: "daily_cost", dotTurnId: null, period: localDate(env.host.clock.nowMs()) }]);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  });

  test("对照：没有排着的信息搜集，照里程碑 1 等下一次请求前再暂停", async () => {
    const env = await createDotEnv({ models: PRICEY });
    envs.push(env);
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 0.5 } }));
    env.faux.setResponses([fauxAssistantMessage("好的"), fauxAssistantMessage("不会发出")]);
    env.send("开始");
    await env.idle();
    expect(env.faux.state.callCount).toBe(1);
    expect(pauses(env)).toEqual([]);
    expect(env.host.dot(env.dotId).status).toBe("idle");
    env.send("再来");
    await env.idle();
    expect(env.faux.state.callCount).toBe(1);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  });

  test("名额空出来时（别的 Dot 的任务结束了），这个 Dot 排着的任务被挡住：它暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    const startedAt = new Date(env.host.clock.nowMs()).toISOString();
    addInfoTask(env.host, { id: "it_other", dotId: "dot_other", status: "running", completedAt: null, startedAt, usage: usage(0.1) });
    queued(env, "it_q");
    await env.idle();
    spentToday(env, "dtn_spent", 1);
    await env.idle();
    // 花到上限之后什么都没发生：没有请求、没有它自己的用量更新。
    expect(pauses(env)).toEqual([]);
    expect(env.host.dot(env.dotId).status).toBe("idle");
    // 别的 Dot 的用量更新不算名额空出来，不查这个 Dot。
    env.host.mutate((d) => d.update("infoTasks", "it_other", { usage: usage(0.2) }));
    await env.idle();
    expect(pauses(env)).toEqual([]);
    env.host.mutate((d) => d.update("infoTasks", "it_other", { status: "completed", completedAt: startedAt }));
    await env.idle();
    expect(pauses(env)).toEqual([{ dotId: env.dotId, reason: "daily_cost", dotTurnId: null, period: localDate(env.host.clock.nowMs()) }]);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  });

  test("改了设置：上限调低到今天已经花的以下，有排着的暂停；没有排着的不暂停（里程碑 1 照旧）；没设上限的不查", async () => {
    const env = await setup();
    spentToday(env, "dtn_spent", 1);
    const sum = vi.spyOn(env.host.store, "sum");
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: null } }));
    queued(env, "it_q");
    await env.idle();
    expect(sum).not.toHaveBeenCalled();
    env.host.mutate((d) => d.update("infoTasks", "it_q", { status: "stopped", completedAt: new Date(env.host.clock.nowMs()).toISOString() }));
    await env.idle();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 0.5 } }));
    await env.idle();
    expect(pauses(env)).toEqual([]);
    expect(env.host.dot(env.dotId).status).toBe("idle");
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 2 } }));
    queued(env, "it_q2");
    await env.idle();
    expect(pauses(env)).toEqual([]);
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    await env.idle();
    expect(pauses(env)).toEqual([{ dotId: env.dotId, reason: "daily_cost", dotTurnId: null, period: localDate(env.host.clock.nowMs()) }]);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    sum.mockRestore();
  });

  test("重启：崩溃前花到了上限、没来得及暂停的，启动对齐之后暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    queued(env, "it_q");
    await env.idle();
    spentToday(env, "dtn_spent", 1.5);
    await env.idle();
    expect(env.host.dot(env.dotId).status).toBe("idle");
    await env.restart();
    await env.idle();
    expect(pauses(env)).toEqual([{ dotId: env.dotId, reason: "daily_cost", dotTurnId: null, period: localDate(env.host.clock.nowMs()) }]);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    // 再重启一次：已经暂停了，不再提交。
    await env.restart();
    await env.idle();
    expect(pauses(env)).toHaveLength(1);
  });

  test("你恢复它之后今天仍到上限：不当场又暂停，排着的仍留在 queued（3.7）；它下一次请求前照常暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    queued(env, "it_q");
    await env.idle();
    spentToday(env, "dtn_spent", 1.5);
    env.host.run("dot.pause", { dotId: env.dotId, reason: "daily_cost" });
    await env.idle();
    const before = pauses(env).length;
    expect(env.host.run("dot.resume", { dotId: env.dotId }).status).toBe("accepted");
    await env.idle();
    expect(pauses(env)).toHaveLength(before);
    expect(env.host.dot(env.dotId).status).toBe("idle");
    expect(env.host.state.get("infoTasks", "it_q")!.status).toBe("queued");
    env.faux.setResponses([fauxAssistantMessage("不会发出")]);
    env.send("继续");
    await env.idle();
    expect(env.faux.state.callCount).toBe(0);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  });

  test("抽水结束时查排着的任务读库出错：只记下，抽水照常收尾（不成为没人接的 rejection），不暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 100 } }));
    queued(env, "it_q");
    await env.idle();
    const count = env.host.store.count.bind(env.host.store);
    const spy = vi.spyOn(env.host.store, "count").mockImplementation((c, where) => {
      if (c === "infoTasks" && (where as { status?: unknown }).status === "queued") throw new Error("读库出错");
      return count(c, where);
    });
    env.faux.setResponses([fauxAssistantMessage("好的")]);
    env.send("开始");
    await env.idle();
    expect(env.faux.state.callCount).toBe(1);
    expect(spy).toHaveBeenCalled();
    expect(env.logger.lines.filter((l) => l.includes("查排着的信息搜集出错"))).toEqual([`error Dot ${env.dotId} 查排着的信息搜集出错 读库出错`]);
    expect(pauses(env)).toEqual([]);
    expect(env.host.dot(env.dotId).status).toBe("idle");
    spy.mockRestore();
    // 之后照常：下一轮结束时再查。
    env.faux.setResponses([fauxAssistantMessage("好的")]);
    env.send("再来");
    await env.idle();
    expect(env.faux.state.callCount).toBe(2);
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });
});
