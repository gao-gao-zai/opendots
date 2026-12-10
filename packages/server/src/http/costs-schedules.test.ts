// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 C 块的读接口（m5-spec 6.4、6.8、7.3、11.1）：GET /dots/:id/costs、GET /costs、GET /schedules、POST /schedules/preview。
// 读模型是内存的（FakeReadStore），实体用 Draft 直接写进去；不发命令。
import { CLAUDE_RUNTIME_ID, type AgentSpend } from "@opendots/contracts";
import { Draft, localDate } from "@opendots/core";
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { T0, makeHarness, type Harness } from "./test-helpers.ts";

const NOW = new Date(T0).toISOString();
let n = 0;

function put(h: Harness, fn: (d: Draft) => void): void {
  const d = new Draft(h.store, { now: h.clock.now(), newId: (k) => `${k}_${++n}` });
  fn(d);
  h.store.apply(d.output(), `cmd:test:${++n}`, h.clock.now());
}

function spend(costUsd: number | null, source: AgentSpend["source"] = "proxy_estimate"): AgentSpend {
  return { seq: 1, requests: 1, inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "m", costUsd, source, priceRef: null, complete: true };
}

async function withCosts(): Promise<Harness> {
  const h = await makeHarness();
  put(h, (d) => {
    d.put("dots", fx.dot({ id: "dot_1", name: "小点", budget: { daily: { kind: "usd", usd: 1 }, monthly: { kind: "inherit" } } }));
    d.put("dots", fx.dot({ id: "dot_2", name: "另一个", currentSessionId: "dss_2" }));
    d.put("dotTurns", fx.dotTurn({ id: "dtn_1", dotId: "dot_1", sessionId: "dss_1", costUsd: 0.2, startedAt: NOW }));
    d.put("agentTurns", fx.agentTurn({ id: "atn_1", agentId: "ag_1", dotId: "dot_1", startedAt: NOW, spend: spend(0.5) }));
    d.put("agentTurns", fx.agentTurn({ id: "atn_2", agentId: "ag_1", ordinal: 1, dotId: "dot_1", startedAt: NOW, spend: spend(null) }));
    d.put("agentTurns", fx.agentTurn({ id: "atn_3", agentId: "ag_2", dotId: "dot_1", startedAt: NOW, spend: spend(null, "unmetered") }));
    d.put("agentTurns", fx.agentTurn({ id: "atn_4", agentId: "ag_3", dotId: null, startedAt: NOW, spend: spend(0.3, "agent_reported") }));
  });
  return h;
}

describe("GET /dots/:id/costs", () => {
  it("今天、本月的花费按自己、信息搜集、Agent 拆开，按来源分行；单价未知的轮次单独数；上限的现状", async () => {
    const h = await withCosts();
    const res = await h.request("GET", "/api/v1/dots/dot_1/costs");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body).toMatchObject({ dotId: "dot_1", metered: true, status: "idle", warnPercent: 80, autoResume: true });
    expect(body.today).toMatchObject({ period: localDate(T0), self: 0.2, info: 0, agents: 0.5, unpricedAgentTurns: 1 });
    expect(body.today.totalUsd).toBeCloseTo(0.7, 12);
    expect(body.today.bySource.map((r: { source: string }) => r.source)).toEqual(["measured", "proxy_estimate"]);
    expect(body.today.bySource[1]).toMatchObject({ source: "proxy_estimate", agents: 0.5, label: "平台按代理读到的用量估算" });
    expect(body.caps).toEqual([expect.objectContaining({ scope: "dot", periodKind: "daily", limitUsd: 1, reached: false, warned: false })]);
    expect((await h.request("GET", "/api/v1/dots/dot_9/costs")).status).toBe(404);
    expect((await h.request("GET", "/api/v1/dots/dot_1/costs", { cookie: null })).status).toBe(401);
  });
});

describe("GET /dots/:id/costs 的不计量用量和额度（审查 SPEND-1）", () => {
  it("订阅额度、登录方式不明的按来源列轮数和 token（Dot 自己的和它派出的 Agent 一起算）；外部大脑带上对方报的额度百分比", async () => {
    const h = await makeHarness();
    put(h, (d) => {
      d.put("agentRuntimes", fx.agentRuntime({ id: CLAUDE_RUNTIME_ID, kind: "claude", name: "Claude", source: "builtin", launch: null, claude: { auth: "subscription" } }));
      d.put("dots", fx.dot({ id: "dot_s", model: null, brain: { kind: "claude", runtimeId: CLAUDE_RUNTIME_ID } as never }));
      d.put("dotTurns", fx.dotTurn({ id: "dtn_s1", dotId: "dot_s", startedAt: NOW, costUsd: 0, costSource: "unmetered", inputTokens: 1200, outputTokens: 300 }));
      d.put("dotTurns", fx.dotTurn({ id: "dtn_s2", dotId: "dot_s", startedAt: NOW, costUsd: 0, costSource: "unmetered", inputTokens: 800, outputTokens: null }));
      d.put("agentTurns", fx.agentTurn({ id: "atn_s1", agentId: "ag_s", dotId: "dot_s", startedAt: NOW, spend: { ...spend(null, "unmetered"), inputTokens: 50, outputTokens: 5 } }));
      d.put("agentTurns", fx.agentTurn({ id: "atn_s2", agentId: "ag_u", dotId: "dot_s", startedAt: NOW, spend: { ...spend(null, "unknown_auth"), inputTokens: 70, outputTokens: 7 } }));
      d.put("accounts", fx.account({ id: "acc:claude", runtimeId: CLAUDE_RUNTIME_ID, lastSnapshot: { usedPercent: 42, resetsAt: "2026-11-16T00:00:00.000Z", at: NOW, raw: null } }));
    });
    const body = (await (await h.request("GET", "/api/v1/dots/dot_s/costs")).json()) as Record<string, any>;
    expect(body.today.totalUsd).toBe(0);
    expect(body.today.unmeteredUsage).toEqual([
      { source: "unmetered", label: "走订阅额度，不计入花费", selfTurns: 2, agentTurns: 1, inputTokens: 2050, outputTokens: 305 },
      { source: "unknown_auth", label: "登录方式不明，花费没有计入", selfTurns: 0, agentTurns: 1, inputTokens: 70, outputTokens: 7 },
    ]);
    expect(body.quota).toEqual({ usedPercent: 42, resetsAt: "2026-11-16T00:00:00.000Z", at: NOW });
    // API 大脑没有额度；没有不计量的轮次时是空的
    const api = await withCosts();
    const plain = (await (await api.request("GET", "/api/v1/dots/dot_2/costs")).json()) as Record<string, any>;
    expect(plain.quota).toBeNull();
    expect(plain.today.unmeteredUsage).toEqual([]);
  });
});

describe("GET /work-orders/:id 的花费（审查 WO-1）", () => {
  it("平台算好的合计：这张单下的 Agent 轮次（含中途转走的 Agent 在这里跑的）加信息搜集，不含 Dot 自己的对话", async () => {
    const h = await makeHarness();
    put(h, (d) => {
      d.put("dots", fx.dot({ id: "dot_1" }));
      d.put("workOrders", fx.workOrder({ id: "wo_1", dotId: "dot_1", budget: { costUsd: 2, warned: true, reached: false } }));
      d.put("dotTurns", fx.dotTurn({ id: "dtn_1", dotId: "dot_1", sessionId: "dss_1", costUsd: 5, startedAt: NOW }));
      d.put("agentTurns", fx.agentTurn({ id: "atn_1", agentId: "ag_1", dotId: "dot_1", workOrderId: "wo_1", startedAt: NOW, spend: spend(0.5) }));
      // 中途转到别的单的 Agent：在这张单下跑的那一轮照样算
      d.put("agentTurns", fx.agentTurn({ id: "atn_2", agentId: "ag_moved", dotId: "dot_1", workOrderId: "wo_1", startedAt: NOW, spend: spend(0.75) }));
      d.put("agentTurns", fx.agentTurn({ id: "atn_3", agentId: "ag_1", ordinal: 1, dotId: "dot_1", workOrderId: "wo_other", startedAt: NOW, spend: spend(9) }));
      d.put("infoTasks", fx.infoTask({ id: "inf_1", dotId: "dot_1", workOrderId: "wo_1", usage: { modelRequests: 1, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 1, outputTokens: 1, costUsd: 0.25 } }));
    });
    const d = (await (await h.request("GET", "/api/v1/work-orders/wo_1")).json()) as { cost: { totalUsd: number; agentsUsd: number; infoUsd: number } };
    expect(d.cost).toEqual({ totalUsd: 1.5, agentsUsd: 1.25, infoUsd: 0.25, reviewUsd: 0 });
  });
});

describe("GET /costs", () => {
  it("按 Dot（含不属于任何 Dot 的）、按天、按来源；不计量的、单价未知的不算钱", async () => {
    const h = await withCosts();
    const byDot = (await (await h.request("GET", "/api/v1/costs")).json()) as { totalUsd: number; unpricedAgentTurns: number; items: { dotId: string | null; totalUsd: number }[] };
    expect(byDot.totalUsd).toBeCloseTo(1, 12);
    expect(byDot.unpricedAgentTurns).toBe(1);
    expect(byDot.items.map((x) => [x.dotId, Math.round(x.totalUsd * 100) / 100])).toEqual([
      ["dot_1", 0.7],
      ["dot_2", 0],
      [null, 0.3],
    ]);
    const day = localDate(T0);
    const byDay = (await (await h.request("GET", `/api/v1/costs?from=${day}&to=${day}&groupBy=day`)).json()) as { items: { day: string; totalUsd: number }[] };
    expect(byDay.items).toHaveLength(1);
    expect(byDay.items[0]!.day).toBe(day);
    expect(byDay.items[0]!.totalUsd).toBeCloseTo(1, 12);
    const bySource = (await (await h.request("GET", "/api/v1/costs?groupBy=source")).json()) as { items: { source: string; totalUsd: number }[] };
    expect(bySource.items.map((x) => x.source)).toEqual(["measured", "proxy_estimate", "agent_reported"]);
  });

  it("参数不对的 400：日期写错、to 不晚于 from、超过 366 天、groupBy 不认识", async () => {
    const h = await withCosts();
    expect((await h.request("GET", "/api/v1/costs?from=2026-02-30")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/costs?from=yesterday")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/costs?from=2026-11-10&to=2026-11-01")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/costs?from=2025-01-01&to=2026-11-01")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/costs?groupBy=model")).status).toBe(400);
  });
});

describe("定时任务的读接口（m5-spec 7.3）", () => {
  function task(id: string, over: Record<string, unknown> = {}) {
    return {
      id,
      dotId: "dot_1",
      title: "看 CI",
      instruction: "看一眼 CI",
      author: "user" as const,
      viaTokenId: null,
      schedule: { kind: "daily" as const, times: ["09:00"] },
      timezone: "Asia/Shanghai",
      catchUp: "once" as const,
      status: "active" as const,
      nextRunAt: "2026-11-16T01:00:00.000Z",
      seq: 0,
      lastFiredAt: null,
      lastDeliveryId: null,
      firedCount: 0,
      missedCount: 0,
      createdBy: "user" as const,
      requestId: null,
      endsAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      ...over,
    };
  }

  it("GET /schedules：默认不列已删除的；按 dotId、status 筛；带上说法和下一次的本地时间；status 不认识的 400", async () => {
    const h = await makeHarness();
    put(h, (d) => {
      d.put("dots", fx.dot({ id: "dot_1" }));
      d.put("scheduledTasks", task("sch_1"));
      d.put("scheduledTasks", task("sch_2", { status: "deleted", nextRunAt: null }));
      d.put("scheduledTasks", task("sch_3", { dotId: "dot_2", status: "paused" }));
    });
    const all = (await (await h.request("GET", "/api/v1/schedules")).json()) as { items: { id: string; describe: string; nextRunLocal: string | null }[] };
    expect(all.items.map((x) => x.id)).toEqual(["sch_1", "sch_3"]);
    expect(all.items[0]).toMatchObject({ describe: "每天 09:00（Asia/Shanghai）", nextRunLocal: "2026-11-16 09:00" });
    const mine = (await (await h.request("GET", "/api/v1/schedules?dotId=dot_1")).json()) as { items: { id: string }[] };
    expect(mine.items.map((x) => x.id)).toEqual(["sch_1"]);
    const deleted = (await (await h.request("GET", "/api/v1/schedules?status=deleted")).json()) as { items: { id: string }[] };
    expect(deleted.items.map((x) => x.id)).toEqual(["sch_2"]);
    expect((await h.request("GET", "/api/v1/schedules?status=nope")).status).toBe(400);
  });

  it("POST /schedules/preview：接下来 3 次（本地和 UTC）、30 天几次、粗估；写法不对回 ok:false 和原因；什么都不写", async () => {
    const h = await makeHarness();
    put(h, (d) => {
      d.put("dots", fx.dot({ id: "dot_1" }));
      d.put("agentRuntimes", fx.agentRuntime({ id: CLAUDE_RUNTIME_ID, kind: "claude", name: "Claude", source: "builtin", launch: null, claude: { auth: "subscription" } }));
      d.put("dots", fx.dot({ id: "dot_sub", model: null, brain: { kind: "claude", runtimeId: CLAUDE_RUNTIME_ID } as never }));
    });
    const before = h.sink.commands.length;
    const res = await h.request("POST", "/api/v1/schedules/preview", { body: { schedule: { kind: "daily", times: ["09:00"] }, timezone: "Asia/Shanghai" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body).toMatchObject({
      ok: true,
      timezone: "Asia/Shanghai",
      nextRuns: ["2026-11-15T01:00:00.000Z", "2026-11-16T01:00:00.000Z", "2026-11-17T01:00:00.000Z"],
      nextRunsLocal: ["2026-11-15 09:00", "2026-11-16 09:00", "2026-11-17 09:00"],
      estimate: null,
    });
    expect(body.runsPer30Days).toBe(30);
    const bad = (await (await h.request("POST", "/api/v1/schedules/preview", { body: { schedule: { kind: "interval", everyMinutes: 5 } } })).json()) as { ok: boolean; reason: string };
    expect(bad.ok).toBe(false);
    expect(bad.reason).toContain("在设置的“定时任务”里可以改");
    expect((await h.request("POST", "/api/v1/schedules/preview", { body: { schedule: { kind: "daily", times: ["09:00"] }, timezone: "Mars/Olympus" } })).status).toBe(400);
    expect((await h.request("POST", "/api/v1/schedules/preview", { body: { schedule: { kind: "daily", times: ["09:00"] }, dotId: "dot_9" } })).status).toBe(404);
    // 订阅的外部大脑：粗估照实说不按美元计。
    const sub = (await (await h.request("POST", "/api/v1/schedules/preview", { body: { schedule: { kind: "daily", times: ["09:00"] }, dotId: "dot_sub" } })).json()) as Record<string, any>;
    expect(sub.estimate).toMatchObject({ perRunUsd: null, note: expect.stringContaining("订阅") });
    expect(h.sink.commands.length).toBe(before);
  });
});
