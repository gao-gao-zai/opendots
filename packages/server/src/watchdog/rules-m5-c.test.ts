// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 C 块的巡检规则（m5-spec 6.6、6.7、7.4）：schedule_due 按任务的 seq 当 version；budget_period 的平台翻周期、
// Dot 和平台总的提醒线、任务单预算。没设任何上限时一次求和都不做（不变量 16）。
import { DEFAULT_SETTINGS, ids, type Settings } from "@opendots/contracts";
import { BUDGET_PLATFORM, BUDGET_TOTAL, Draft, MemoryState, budgetPeriodVersion, localDate, localDayRange } from "@opendots/core";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { TABLES } from "../store/tables.ts";
import { sumSql } from "../store/where.ts";
import { InMemoryActivityTracker } from "./activity.ts";
import { evaluateWatchdog, watchdogCommand, type WatchdogFire, type WatchdogView } from "./rules.ts";

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse("2026-11-15T04:00:00.000Z");
const NOW = new Date(NOW_MS).toISOString();
let n = 0;

function world(fn: (d: Draft) => void, budget: Partial<Settings["budget"]> = {}) {
  const state = new MemoryState();
  const d = new Draft(state, { now: NOW, newId: (k) => `${k}_${++n}` });
  fn(d);
  state.apply(d.output(), `cmd:test:${++n}`, NOW);
  const settings: Settings = { ...DEFAULT_SETTINGS, budget: { ...DEFAULT_SETTINGS.budget, ...budget } };
  return { state, settings };
}

function fires(w: ReturnType<typeof world>, rule: string, nowMs = NOW_MS, view: WatchdogView = w.state): WatchdogFire[] {
  return evaluateWatchdog(view, { nowMs, settings: w.settings, activity: new InMemoryActivityTracker() }).filter((f) => f.rule === rule);
}

function spend(costUsd: number) {
  return { seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "m", costUsd, source: "proxy_estimate", priceRef: null, complete: true } as const;
}

function task(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    dotId: "dot_1",
    title: "t",
    instruction: "i",
    author: "user" as const,
    viaTokenId: null,
    schedule: { kind: "daily" as const, times: ["09:00"] },
    timezone: "UTC",
    catchUp: "once" as const,
    status: "active" as const,
    nextRunAt: NOW,
    seq: 3,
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

describe("schedule_due（m5-spec 7.4）", () => {
  it("到点（含正好到点）的生效中任务触发，version 是 seq；没到点的、暂停的、删掉的不触发；命令编号固定", () => {
    const w = world((d) => {
      d.put("dots", fx.dot({ id: "dot_1" }));
      d.put("scheduledTasks", task("sch_now"));
      d.put("scheduledTasks", task("sch_late", { nextRunAt: new Date(NOW_MS - 3 * DAY_MS).toISOString(), seq: 9 }));
      d.put("scheduledTasks", task("sch_later", { nextRunAt: new Date(NOW_MS + 1).toISOString() }));
      d.put("scheduledTasks", task("sch_paused", { status: "paused" }));
      d.put("scheduledTasks", task("sch_gone", { status: "deleted", nextRunAt: null }));
    });
    const f = fires(w, "schedule_due").sort((a, b) => a.objectId.localeCompare(b.objectId));
    expect(f).toEqual([
      { rule: "schedule_due", objectId: "sch_late", version: 9, repeat: null },
      { rule: "schedule_due", objectId: "sch_now", version: 3, repeat: null },
    ]);
    expect(watchdogCommand(f[1]!, NOW).commandId).toBe(ids.watchdog("schedule_due", "sch_now", 3));
    expect(fires(w, "schedule_due", NOW_MS + 1).map((x) => x.objectId)).toContain("sch_later");
  });
});

describe("SQLite：Agent 花费的求和走覆盖索引（巡检每 30 秒求一次，不随历史变慢）", () => {
  it("按 Dot 和日期：agent_turns_by_dot_started 范围查找；按任务单：agent_turns_by_work_order；不属于任何 Dot 的：dot_id IS NULL 也走索引", () => {
    const db = openDatabase(":memory:");
    try {
      const day = localDayRange(NOW_MS);
      const plan = (field: string, where: Record<string, unknown>) => {
        const q = sumSql(TABLES.agentTurns, field, where);
        return db
          .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, ...q.params)
          .map((r) => r.detail)
          .join(" | ");
      };
      const byDot = plan("spend.costUsd", { dotId: "dot_1", startedAt: { gte: day.from, lt: day.to } });
      expect(byDot).toMatch(/^SEARCH t USING COVERING INDEX agent_turns_by_dot_started \(dot_id=\? AND started_at>\? AND started_at<\?\)$/);
      const unowned = plan("spend.costUsd", { dotId: null, startedAt: { gte: day.from, lt: day.to } });
      expect(unowned).toMatch(/^SEARCH t USING COVERING INDEX agent_turns_by_dot_started \(dot_id=\? AND started_at>\? AND started_at<\?\)$|IS NULL/);
      expect(unowned).not.toMatch(/SCAN t\b/);
      expect(plan("spend.costUsd", { workOrderId: "wo_1" })).toMatch(/^SEARCH t USING COVERING INDEX agent_turns_by_work_order \(work_order_id=\?\)$/);
      // 花费从单独的列取，不 json_extract 整个 payload。
      expect(sumSql(TABLES.agentTurns, "spend.costUsd", { dotId: "dot_1" }).sql).toBe("SELECT TOTAL(t.cost_usd) AS s FROM agent_turns t WHERE t.dot_id = ?");
    } finally {
      db.close();
    }
  });
});

describe("budget_period（m5-spec 6.6、6.7）", () => {
  it("没设任何上限、没有任务单预算：不触发，也不求和", () => {
    const w = world((d) => {
      d.put("dots", fx.dot({ id: "dot_1" }));
      d.put("agentTurns", fx.agentTurn({ id: "atn_1", dotId: "dot_1", startedAt: NOW, spend: spend(100) }));
    });
    let sums = 0;
    const view: WatchdogView = {
      find: w.state.find.bind(w.state),
      get: w.state.get.bind(w.state),
      sum: (...a: Parameters<MemoryState["sum"]>) => {
        sums++;
        return w.state.sum(...a);
      },
    };
    expect(fires(w, "budget_period", NOW_MS, view)).toEqual([]);
    expect(sums).toBe(0);
  });

  it("因花费暂停、周期翻过了：平台检查一次，version 是本地日期；你手动暂停的不算；关了自动恢复不算；过期的放行也算", () => {
    const yesterday = localDate(NOW_MS - DAY_MS);
    const paused = world((d) => {
      d.put("dots", fx.dot({ id: "dot_1", status: "paused", pauseReason: "daily_cost", pausedPeriod: yesterday }));
    });
    const version = budgetPeriodVersion(NOW_MS);
    expect(fires(paused, "budget_period")).toEqual([{ rule: "budget_period", objectId: BUDGET_PLATFORM, version, repeat: null }]);
    expect(String(version)).toBe(localDate(NOW_MS).replaceAll("-", ""));
    // 同一天又查一次：编号一样，总线去重。
    expect(watchdogCommand(fires(paused, "budget_period")[0]!, NOW).commandId).toBe(ids.watchdog("budget_period", BUDGET_PLATFORM, version));
    // 周期还没翻过的不算。
    const today = world((d) => d.put("dots", fx.dot({ id: "dot_1", status: "paused", pauseReason: "daily_cost", pausedPeriod: localDate(NOW_MS) })));
    expect(fires(today, "budget_period")).toEqual([]);
    const user = world((d) => d.put("dots", fx.dot({ id: "dot_1", status: "paused", pauseReason: "user" })));
    expect(fires(user, "budget_period")).toEqual([]);
    const off = world((d) => d.put("dots", fx.dot({ id: "dot_1", status: "paused", pauseReason: "daily_cost", pausedPeriod: yesterday })), { autoResume: false });
    expect(fires(off, "budget_period")).toEqual([]);
    const override = world((d) => d.put("dots", fx.dot({ id: "dot_1", capOverride: { daily: yesterday } })));
    expect(fires(override, "budget_period").map((f) => f.objectId)).toEqual([BUDGET_PLATFORM]);
  });

  it("Dot 到提醒线：repeat 是要发的种类（日提醒 1、月提醒 2）；平台总的单独一条", () => {
    const w = world(
      (d) => {
        d.put("dots", fx.dot({ id: "dot_1", budget: { daily: { kind: "usd", usd: 1 }, monthly: { kind: "usd", usd: 1.05 } } }));
        d.put("agentTurns", fx.agentTurn({ id: "atn_1", dotId: "dot_1", startedAt: NOW, spend: spend(0.85) }));
      },
      { totalDailyUsd: 1 },
    );
    const f = fires(w, "budget_period").sort((a, b) => a.objectId.localeCompare(b.objectId));
    expect(f).toEqual([
      { rule: "budget_period", objectId: "dot_1", version: budgetPeriodVersion(NOW_MS), repeat: 3 },
      { rule: "budget_period", objectId: BUDGET_TOTAL, version: budgetPeriodVersion(NOW_MS), repeat: 1 },
    ]);
  });

  it("任务单预算到 80%：repeat 1；到 100%：repeat 2；version 是任务单更新时间（秒），已经提醒过的不再触发", () => {
    const at = new Date(NOW_MS - 60_000).toISOString();
    const w = world((d) => {
      d.put("dots", fx.dot({ id: "dot_1" }));
      d.put("workOrders", fx.workOrder({ id: "wo_1", dotId: "dot_1", status: "working", budget: { costUsd: 1, warned: false, reached: false }, updatedAt: at }));
      d.put("workOrders", fx.workOrder({ id: "wo_2", dotId: "dot_1", status: "working", budget: { costUsd: 1, warned: true, reached: false }, updatedAt: at }));
      d.put("workOrders", fx.workOrder({ id: "wo_3", dotId: "dot_1", status: "working", budget: { costUsd: 1, warned: true, reached: true }, updatedAt: at }));
      d.put("agentTurns", fx.agentTurn({ id: "atn_1", dotId: "dot_1", workOrderId: "wo_1", startedAt: NOW, spend: spend(0.8) }));
      d.put("agentTurns", fx.agentTurn({ id: "atn_2", dotId: "dot_1", workOrderId: "wo_2", startedAt: NOW, spend: spend(1) }));
      d.put("agentTurns", fx.agentTurn({ id: "atn_3", dotId: "dot_1", workOrderId: "wo_3", startedAt: NOW, spend: spend(5) }));
    });
    const v = Math.floor(Date.parse(at) / 1000);
    expect(fires(w, "budget_period").sort((a, b) => a.objectId.localeCompare(b.objectId))).toEqual([
      { rule: "budget_period", objectId: "wo_1", version: v, repeat: 1 },
      { rule: "budget_period", objectId: "wo_2", version: v, repeat: 2 },
    ]);
  });
});
