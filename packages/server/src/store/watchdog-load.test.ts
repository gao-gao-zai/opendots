// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type ApprovalReviewAudit } from "@opendots/contracts";
import { workOrderCostParts } from "@opendots/core";
import { listFixture } from "./list-testing.ts";
import { fx } from "./fixtures.ts";
import { TABLES } from "./tables.ts";
import { evaluateWatchdog, evaluateWatchdogAsync } from "../watchdog/rules.ts";
import type { WatchdogView } from "../watchdog/view.ts";
import { InMemoryActivityTracker } from "../watchdog/activity.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => { vi.restoreAllMocks(); fixtures.splice(0).forEach(f => f.close()); });
function setup() { const f = listFixture({ orders: 0 }); fixtures.push(f); return f; }
const now = "2026-11-15T00:00:00.000Z";
const input = () => ({ settings: DEFAULT_SETTINGS, nowMs: Date.parse(now), activity: new InMemoryActivityTracker() });
const spend = (costUsd: number | null) => ({ seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
  cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: null, costUsd, source: "measured" as const, priceRef: null, complete: true });
function audit(workOrderId: string, costUsd: number | null, patch: Partial<ApprovalReviewAudit> = {}): ApprovalReviewAudit {
  return { status: "manual", model: fx.dot().model!, policyHash: "policy", requestHash: "request", requestedAt: now,
    startedAt: now, completedAt: now, workOrderId, reason: "offline", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd }, ...patch };
}
function legacy(store: ReturnType<typeof setup>["store"]): WatchdogView {
  return { find: store.find.bind(store), get: store.get.bind(store), sum: store.sum.bind(store) };
}

describe("C50/C51 bounded scalar watchdog", () => {
  it("大批历史或尚未到期的待审批不解析正文，到期审批与阻塞/异步问题仍沿用原阈值", () => {
    const f = setup(), old = new Date(Date.parse(now) - 60 * 60_000).toISOString();
    f.db.tx(() => {
      for (let i = 0; i < 120; i++) {
        f.projector.upsert("requests", fx.request({ id: "recent_" + i, kind: "agent_approval", createdAt: now, body: "x".repeat(65536) }));
        f.projector.upsert("requests", fx.request({ id: "historical_" + i, kind: "agent_approval", status: "resolved", resolvedAt: now,
          createdAt: old, body: "x".repeat(65536), autoReview: audit("history", 0.1) }));
      }
      f.projector.upsert("requests", fx.request({ id: "due_approval", kind: "agent_approval", createdAt: old }));
      f.projector.upsert("requests", fx.request({ id: "due_blocking", kind: "agent_question", isBlocking: true, createdAt: old }));
      f.projector.upsert("requests", fx.request({ id: "later_async", kind: "agent_question", isBlocking: false, createdAt: old }));
    });
    const config = { ...input(), settings: { ...DEFAULT_SETTINGS, watchdog: { ...DEFAULT_SETTINGS.watchdog,
      approvalRemindMin: 15, approvalRepeatMin: 15, blockingQuestionMin: 10, asyncQuestionMin: 120 } } };
    const expected = evaluateWatchdog(legacy(f.store), config);
    expect(expected.map(fire => fire.objectId).sort()).toEqual(["due_approval", "due_blocking"]);
    const parse = vi.spyOn(TABLES.requests, "fromRow").mockImplementation(() => { throw Error("request body parsed"); });
    const find = vi.spyOn(f.store, "find");
    expect(evaluateWatchdog(f.store, config)).toEqual(expected);
    expect(parse).not.toHaveBeenCalled();
    expect(find.mock.calls.filter(([collection]) => collection === "requests")).toHaveLength(0);
  });

  it("标量巡检保留正文主键类型校验，数值id不能被TEXT投影隐式接受", () => {
    const f = setup();
    f.projector.upsert("workOrders", fx.workOrder({ id: "7", status: "working" }));
    f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.id',7) WHERE work_order_id='7'");
    expect(() => evaluateWatchdog(legacy(f.store), input())).toThrow("任务单投影主键与正文不一致");
    expect(() => evaluateWatchdog(f.store, input())).toThrow("任务单投影主键与正文不一致");
  });

  it("批量费用与逐单原算法相同：未知金额、未开始审核、替换归属、回滚和浮点阈值", async () => {
    const f = setup();
    const limits = [0.01, 0.010000001, 0.8, 1, 1.000000001, 1e9];
    f.db.tx(() => {
      for (let index = 0; index < limits.length; index++) {
        const id = "money_" + index;
        f.projector.upsert("workOrders", fx.workOrder({ id, status: "working", deadline: now,
          budget: { costUsd: limits[index]!, warned: false, reached: false } }));
        for (const [i, cost] of [null, 0.1, 0.7, 1e-10].entries()) {
          f.projector.upsert("agentTurns", fx.agentTurn({ id: `${id}_turn_${i}`, agentId: id + "_agent", ordinal: i, workOrderId: id, spend: spend(cost) }));
        }
        const task = fx.infoTask({ id: `${id}_info`, workOrderId: id });
        f.projector.upsert("infoTasks", { ...task, usage: { ...task.usage, costUsd: 0.1 } });
        f.projector.upsert("requests", fx.request({ id: `${id}_review`, autoReview: audit(id, 0.1) }));
        f.projector.upsert("requests", fx.request({ id: `${id}_queued`, autoReview: audit(id, 999, { startedAt: null }) }));
        f.projector.upsert("requests", fx.request({ id: `${id}_unknown`, autoReview: audit(id, null) }));
      }
    });
    const ids = limits.map((_, i) => "money_" + i);
    for (const [id, parts] of f.store.watchdogWorkOrderCosts(ids)) expect(parts).toEqual(workOrderCostParts(f.store, id));
    const expected = evaluateWatchdog(legacy(f.store), input());
    const sum = vi.spyOn(f.store, "sum");
    const bodies = vi.spyOn(TABLES.workOrders, "fromRow").mockImplementation(() => { throw Error("full body parsed"); });
    expect(evaluateWatchdog(f.store, input())).toEqual(expected);
    expect(await evaluateWatchdogAsync(f.store, input(), async () => {})).toEqual(expected);
    expect(bodies).not.toHaveBeenCalled();
    expect(sum).not.toHaveBeenCalled();
    bodies.mockRestore(); sum.mockRestore();
    // Source corrections move cost to the recorded order without a stale rollup.
    const before = f.store.watchdogWorkOrderCosts(ids);
    expect(() => f.db.tx(() => {
      f.projector.upsert("agentTurns", fx.agentTurn({ id: "money_0_turn_1", agentId: "money_0_agent", ordinal: 1, workOrderId: "money_1", spend: spend(0.4) }));
      expect(f.store.watchdogWorkOrderCosts(ids).get("money_1")!.agents).toBeGreaterThan(before.get("money_1")!.agents);
      throw Error("rollback");
    })).toThrow("rollback");
    expect(f.store.watchdogWorkOrderCosts(ids)).toEqual(before);
    f.projector.upsert("agentTurns", fx.agentTurn({ id: "money_0_turn_1", agentId: "money_0_agent", ordinal: 1, workOrderId: "money_1", spend: spend(0.4) }));
    for (const [id, parts] of f.store.watchdogWorkOrderCosts(ids)) expect(parts).toEqual(workOrderCostParts(f.store, id));
    expect(evaluateWatchdog(f.store, input())).toEqual(evaluateWatchdog(legacy(f.store), input()));
  });

  it("密集历史只读覆盖索引；一轮三个聚合，正文与逐单 sum 都不读取", () => {
    const f = setup();
    f.db.tx(() => {
      for (let i = 0; i < 32; i++) f.projector.upsert("workOrders", fx.workOrder({ id: "history_" + i, status: "working",
        description: "x".repeat(65536), budget: { costUsd: 1, warned: false, reached: false } }));
      for (let i = 0; i < 4096; i++) f.projector.upsert("agentTurns", fx.agentTurn({ id: "history_turn_" + i, ordinal: i,
        workOrderId: "history_" + (i % 32), spend: spend(i % 7 ? 0.01 : null) }));
    });
    const expected = evaluateWatchdog(legacy(f.store), input());
    vi.spyOn(TABLES.workOrders, "fromRow").mockImplementation(() => { throw Error("full body parsed"); });
    const sums = vi.spyOn(f.store, "sum"), reads = vi.spyOn(f.db, "all");
    expect(evaluateWatchdog(f.store, input())).toEqual(expected);
    expect(sums).not.toHaveBeenCalled();
    const grouped = reads.mock.calls.filter(([sql]) => sql.includes("TOTAL(") && sql.includes("GROUP BY"));
    expect(grouped).toHaveLength(3);
    for (const [sql, ...params] of grouped) {
      const plan = f.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, ...params).map(row => row.detail).join(" | ");
      expect(plan).toMatch(/SEARCH .*USING (?:COVERING )?INDEX/);
      expect(plan).not.toMatch(/SCAN (?:agent_turns|info_tasks|requests)\b/);
    }
  });

  it("生产入口每页最多128单且让出循环；中途停止能先落地，持续建单不会延长本轮高水位", async () => {
    const f = setup();
    f.db.tx(() => {
      for (let index = 0; index < 300; index++) f.projector.upsert("workOrders", fx.workOrder({
        id: "load_" + String(index).padStart(4, "0"), status: "working", deadline: now,
        budget: { costUsd: 1, warned: false, reached: false } }));
    });
    const pages = vi.spyOn(f.store, "watchdogWorkOrders");
    let yields = 0;
    const fires = await evaluateWatchdogAsync(f.store, input(), async () => {
      yields++;
      // This is the event-loop boundary an owner stop handler can use. No read
      // transaction remains held while it writes the current task state.
      expect(f.db.inTransaction).toBe(false);
      if (yields === 2) {
        const target = f.store.get("workOrders", "load_0250")!;
        f.projector.upsert("workOrders", { ...target, status: "canceled" });
      }
      f.projector.upsert("workOrders", fx.workOrder({ id: "zz_new_" + yields, status: "working", deadline: now }));
    });
    expect(yields).toBe(3);
    expect(pages).toHaveBeenCalledTimes(3);
    expect(pages.mock.results.every(result => result.type === "return" && result.value.length <= 128)).toBe(true);
    expect(fires.filter(fire => fire.rule === "work_order_deadline")).toHaveLength(299);
    expect(fires.some(fire => fire.objectId === "load_0250" || fire.objectId.startsWith("zz_new_"))).toBe(false);
    expect(evaluateWatchdog(f.store, input()).filter(fire => fire.objectId.startsWith("zz_new_"))).toHaveLength(3);
  });
});
