// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApprovalReviewAudit, EventBody, Request } from "@opendots/contracts";
import { Draft, MemoryState, capReport, costBySource, dotCostParts, reviewCostInRange, totalCostInRange, unpricedReviews, workOrderCostParts, type StateView } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { Projector } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { TABLES } from "./tables.ts";
import { sumSql } from "./where.ts";

const FROM = "2026-12-08T00:00:00.000Z";
const TO = "2026-12-09T00:00:00.000Z";
const RANGE = { from: FROM, to: TO };
const dbs: Db[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function reviewed(id: string, costUsd: number | null, patch: Partial<ApprovalReviewAudit> = {}, request: Partial<Request> = {}): Request {
  return fx.request({ id, createdAt: "2026-12-07T23:59:00.000Z", ...request, autoReview: {
    status: "manual", model: fx.dot().model!, policyHash: "policy", requestHash: "request", requestedAt: "2026-12-07T23:59:00.000Z",
    startedAt: FROM, completedAt: TO, workOrderId: "wo_original", reason: "test",
    usage: { input: 10, output: 2, cacheRead: 1, cacheWrite: 0, costUsd }, ...patch,
  } });
}

function setup(requests: Request[]) {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const mem = new MemoryState();
  const projector = new Projector(db);
  const bodies: EventBody[] = [
    { type: "dot.created", payload: fx.dot({ budget: { daily: { kind: "usd", usd: 0.25 }, monthly: { kind: "none" } } }) },
    { type: "agent.updated", payload: fx.agent({ workOrderId: "wo_moved", dotId: "dot_moved" }) },
    ...requests.map((payload): EventBody => ({ type: "request.updated", payload })),
  ];
  db.tx(() => bodies.forEach((body, i) => {
    const e = appendEvent(db, { eventId: `evt_review_${i}`, body, commandId: `cmd_review_${i}`, occurredAt: FROM });
    projector.apply(e);
    mem.applyEvent(body, `cmd_review_${i}`);
  }));
  return { db, store, mem };
}

describe("自动审核费用", () => {
  it("原生和平台拒绝记录没有独立模型账单，也不增加未知价格次数", () => {
    const { store, mem } = setup([
      reviewed("req_independent", 0.03),
      ...(["native_codex", "native_claude", "platform"] as const).map((source) => reviewed(`req_${source}`, null, {
        source, model: null, status: "denied", startedAt: null, usage: null,
      })),
    ]);
    for (const view of [store, mem]) {
      expect(reviewCostInRange(view, RANGE)).toBeCloseTo(0.03);
      expect(unpricedReviews(view, RANGE)).toBe(0);
      expect(workOrderCostParts(view, "wo_original").review).toBeCloseTo(0.03);
    }
  });
  it("按审核开始时间、请求 Dot 和审核任务单快照归属；无 Dot 的审核只纳入平台，未知金额独立计数", () => {
    const { store, mem } = setup([
      reviewed("req_known", 0.25), reviewed("req_unknown", null),
      reviewed("req_unowned", 0.5, {}, { dotId: null }),
      reviewed("req_queued", 7, { status: "queued", startedAt: null }),
      reviewed("req_before", 7, { startedAt: "2026-12-07T23:59:59.999Z" }),
      reviewed("req_after", 7, { startedAt: TO }),
      reviewed("req_no_usage", null, { usage: null }), fx.request({ id: "req_legacy" }),
    ]);
    for (const view of [store, mem]) {
      expect(dotCostParts(view, "dot_1", RANGE)).toEqual({ self: 0, info: 0, agents: 0, review: 0.25 });
      expect(dotCostParts(view, "dot_moved", RANGE).review).toBe(0);
      expect(totalCostInRange(view, RANGE)).toBe(0.75);
      expect(reviewCostInRange(view, RANGE, null)).toBe(0.5);
      expect(unpricedReviews(view, RANGE, "dot_1")).toBe(1);
      expect(costBySource(view, RANGE).measured).toEqual({ self: 0, info: 0, agents: 0, review: 0.75 });
      // 任务单统计不限制日期，但排除从未启动的审核。
      expect(workOrderCostParts(view, "wo_original")).toEqual({ agents: 0, info: 0, review: 14.75, total: 14.75 });
      expect(workOrderCostParts(view, "wo_moved").total).toBe(0);
      expect(capReport(view, "dot_1", Date.parse(FROM) + 12 * 3600_000)).toContainEqual(expect.objectContaining({ scope: "dot", periodKind: "daily", reached: true }));
    }
  });

  it("Draft 替换同一审核费用不累加；SQLite 和内存基础相同", () => {
    const { store, mem } = setup([reviewed("req_replace", 0.25)]);
    for (const base of [store, mem]) {
      const draft = new Draft(base, { now: FROM, newId: () => "unused" });
      draft.put("requests", reviewed("req_replace", 0.4));
      expect(totalCostInRange(draft, RANGE)).toBeCloseTo(0.4);
      draft.put("requests", reviewed("req_replace", null));
      expect(totalCostInRange(draft, RANGE)).toBe(0);
      expect(unpricedReviews(draft, RANGE)).toBe(1);
      expect(totalCostInRange(base, RANGE)).toBe(0.25);
    }
  });

  it("Dot 周期和任务单统计使用审核表达式索引，不读出请求全文", () => {
    const { db, store } = setup([reviewed("req_index", 0.25)]);
    const view: Pick<StateView, "sum"> = { sum: store.sum.bind(store) };
    expect(reviewCostInRange(view, RANGE, "dot_1")).toBe(0.25);
    const queries = [
      { where: { dotId: "dot_1", "autoReview.startedAt": { gte: FROM, lt: TO } }, index: "requests_review_by_dot_started" },
      { where: { "autoReview.workOrderId": "wo_original", "autoReview.startedAt": {} }, index: "requests_review_by_work_order" },
    ];
    for (const { where, index } of queries) {
      const q = sumSql(TABLES.requests, "autoReview.usage.costUsd", where);
      const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, ...q.params).map((r) => r.detail).join(" | ");
      expect(plan).toMatch(new RegExp(`SEARCH t USING(?: COVERING)? INDEX ${index}\\b`));
      expect(plan).not.toMatch(/SCAN t\b/);
    }
  });
});
