// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listMigrations } from "../db/migrate.ts";
import { openDatabase } from "../db/database.ts";
import { listFixture } from "./list-testing.ts";
import { fx } from "./fixtures.ts";
import { Projector, rebuildProjections } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { TABLES } from "./tables.ts";
import { appendEvent } from "./event-log.ts";
import { BoardResponse } from "../http/work-order-board.ts";
import { evaluateWatchdog } from "../watchdog/rules.ts";
import { InMemoryActivityTracker } from "../watchdog/activity.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => { vi.restoreAllMocks(); fixtures.splice(0).forEach(f => f.close()); });
function setup(orders = 96) { const f = listFixture({ orders, bodyBytes: 65536 }); fixtures.push(f); return f; }
async function board(f: ReturnType<typeof setup>, query = "") {
  const response = await f.owner.request("/api/v1/work-orders?managed=1&view=board&closed=all" + query);
  expect(response.status).toBe(200);
  return BoardResponse.parse(await response.json());
}
const managed = { goalId: "goal", goalTitle: "ÄNDERUNG", revision: 1, scope: { kind: "materials" as const }, criteria: [], dependsOn: [], paused: false, history: [] };

describe("C40 全应用高负载读取与可靠性", () => {
  it("首屏、搜索、侧栏及历史关联引用均只读标量，编号缓存不随百次正文写入重建", async () => {
    const f = setup();
    vi.spyOn(TABLES.workOrders, "fromRow").mockImplementation(() => { throw Error("full body parsed"); });
    const reads = vi.spyOn(f.db, "all");
    const first = await board(f, "&limit=40");
    expect(first.items).toHaveLength(40);
    expect(first.items.every(row => Number.isInteger(row.number) && row.number! > 0)).toBe(true);
    const keysRead = () => reads.mock.calls.filter(([sql]) => sql.startsWith("SELECT work_order_id AS id, created_at AS createdAt FROM all_order_summaries")).length;
    expect(keysRead()).toBe(1);
    const scalarQueries = () => reads.mock.calls.map(([sql]) => sql).filter(sql => /SELECT/i.test(sql));
    expect(scalarQueries().every(sql => !sql.includes("payload_json") && !/FROM work_orders\b/.test(sql))).toBe(true);
    for (let index = 0; index < 100; index++) f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description',?) WHERE work_order_id='wo_000000'", "private progress " + index);
    const sidebar = await board(f, "&dotId=dot_1&sort=activity&limit=2");
    expect(sidebar.total).toBe(12);
    expect(sidebar.items).toHaveLength(2);
    const refs = await board(f, "&ids=wo_000000,wo_000001&history=1&limit=100");
    expect(refs.items.map(row => row.id).sort()).toEqual(["wo_000000", "wo_000001"]);
    expect(keysRead()).toBe(1);
    expect((await f.owner.request("/api/v1/work-orders?managed=1&view=board&closed=all&cursor=" + first.nextCursor)).status).toBe(409);
    expect((await board(f, "&q=%234")).items.map(row => row.id)).toEqual(["wo_000003"]);
    expect((await board(f, "&q=" + encodeURIComponent("离线目标"))).total).toBe(64);
    for (const invalid of ["&ids=", "&ids=" + Array(101).fill("wo_a").join(","), "&ids=a%00b", "&sort=unknown", "&history=0"]) {
      expect((await f.owner.request("/api/v1/work-orders?managed=1&view=board" + invalid)).status).toBe(400);
    }
  });

  it("旧单和已改派单保留全局编号；搜索沿用 Unicode，回滚不污染全局键缓存", async () => {
    const f = setup(0);
    const orders = [fx.workOrder({ id: "wo_a", title: "旧单" }), fx.workOrder({ id: "wo_B", title: "当前", managed }),
      fx.workOrder({ id: "wo_b", title: "已改派", managed: { ...managed, supersededBy: "wo_B" } })];
    for (const order of orders) f.projector.upsert("workOrders", order);
    const sorted = [...orders].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const page = await board(f, "&history=1");
    for (const item of page.items) expect(item.number).toBe(sorted.findIndex(row => row.id === item.id) + 1);
    expect((await board(f)).items.map(row => row.id)).not.toContain("wo_b");
    expect((await board(f, "&q=" + encodeURIComponent("änderung"))).items.map(row => row.id)).toEqual(["wo_B"]);
    const input = { where: {}, tab: "all" as const, closed: "all" as const, search: "", limit: 100, now: "2026-11-15T00:00:00.000Z", includeSuperseded: true };
    expect(() => f.db.tx(() => {
      f.projector.upsert("workOrders", fx.workOrder({ id: "alpha", createdAt: "2020-01-01T00:00:00.000Z" }));
      expect(f.store.workOrderBoard(input).items.find(row => row.id === "alpha")?.number).toBe(1);
      throw Error("rollback");
    })).toThrow("rollback");
    f.projector.upsert("workOrders", fx.workOrder({ id: "beta", createdAt: "2020-01-01T00:00:00.000Z" }));
    expect(f.store.workOrderBoard(input).items.find(row => row.id === "beta")?.number).toBe(1);
    expect(f.store.workOrderBoard(input).items.some(row => row.id === "alpha")).toBe(false);
  });

  it("另一连接新增或删除历史键后编号缓存重读，旧游标不能跨外部提交沿用", async () => {
    const root = mkdtempSync(join(tmpdir(), "od-c40-external-"));
    const file = join(root, "orders.sqlite");
    const f = listFixture({ orders: 96, bodyBytes: 4096, file });
    const other = openDatabase(file);
    try {
      const first = await board(f);
      const writer = new Projector(other);
      writer.upsert("workOrders", fx.workOrder({ id: "external", title: "外部新增", createdAt: "2020-01-01T00:00:00.000Z" }));
      expect((await board(f, "&q=%231")).items.map(row => row.id)).toEqual(["external"]);
      expect((await f.owner.request("/api/v1/work-orders?managed=1&view=board&closed=all&cursor=" + first.nextCursor)).status).toBe(409);
      other.run("DELETE FROM work_orders WHERE work_order_id='external'");
      expect((await board(f, "&q=%231")).items.map(row => row.id)).toEqual(["wo_000000"]);
    } finally { other.close(); f.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("030 独立升级028旧库，摘要无变化不改写，事务回滚和事件重建清除孤儿投影", () => {
    const db = openDatabase(":memory:", { migrate: false });
    try {
      for (const migration of listMigrations().filter(migration => migration.version <= 28)) db.exec(readFileSync(migration.path, "utf8"));
      const projector = new Projector(db);
      const legacy = fx.workOrder({ id: "legacy" });
      const current = fx.workOrder({ id: "current", managed });
      for (const order of [legacy, current]) projector.upsert("workOrders", order);
      const before = db.all("SELECT work_order_id AS id, json_extract(payload_json,'$.title') AS title, created_at AS createdAt FROM work_orders ORDER BY work_order_id");
      const migration = listMigrations().find(migration => migration.version === 30)!;
      expect(migration.name).toBe("030_work_order_read_models.sql");
      db.tx(() => db.exec(readFileSync(migration.path, "utf8")));
      const store = new SqliteStore(db);
      expect(store.workOrderIndex({})).toEqual(before);
      db.exec(`CREATE TEMP TABLE c40_updates(name TEXT);
        CREATE TEMP TRIGGER c40_all AFTER UPDATE ON main.all_order_summaries BEGIN INSERT INTO c40_updates VALUES ('all'); END;
        CREATE TEMP TRIGGER c40_current AFTER UPDATE ON main.current_order_summaries BEGIN INSERT INTO c40_updates VALUES ('current'); END;`);
      projector.upsert("workOrders", { ...current, description: "body only" });
      expect(db.all("SELECT * FROM c40_updates")).toEqual([]);
      expect(() => db.tx(() => { projector.upsert("workOrders", { ...current, title: "rolled back" }); throw Error("rollback"); })).toThrow("rollback");
      expect(store.workOrderIndex({}).find(row => row.id === current.id)?.title).toBe(current.title);
      db.tx(() => {
        const event = appendEvent(db, { eventId: "event-current", body: { type: "work_order.updated", payload: current }, commandId: null, occurredAt: current.updatedAt });
        projector.apply(event);
      });
      db.run("INSERT INTO all_order_summaries SELECT 'orphan', dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group, managed, current, deadline, closed_at, stall_count, stall_level, paused, progress_total, progress_done FROM all_order_summaries WHERE work_order_id='current'");
      expect(rebuildProjections(db)).toBe(1);
      expect(store.workOrderIndex({}).map(row => row.id)).toEqual(["current"]);
      expect(db.all("SELECT work_order_id FROM current_order_summaries")).toEqual([{ work_order_id: "current" }]);
      expect(store.get("workOrders", "current")).toEqual(current);
    } finally { db.close(); }
  });

  it("watchdog 每轮读取标量而不解析正文，下一轮读取当前变更并保留截止与预算规则", () => {
    const f = setup(0);
    const order = fx.workOrder({ id: "due", status: "working", deadline: "2026-11-01T00:00:00.000Z", budget: { costUsd: 1, warned: false, reached: false } });
    f.projector.upsert("workOrders", order);
    f.projector.upsert("agentTurns", fx.agentTurn({ workOrderId: order.id, spend: {
      seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0,
      model: null, costUsd: 1, source: "measured", priceRef: null, complete: true,
    } }));
    const find = vi.spyOn(f.store, "find");
    const scalar = vi.spyOn(f.store, "watchdogWorkOrders");
    const costs = vi.spyOn(f.store, "watchdogWorkOrderCosts");
    const sums = vi.spyOn(f.store, "sum");
    vi.spyOn(TABLES.workOrders, "fromRow").mockImplementation(() => { throw Error("full body parsed"); });
    const input = { settings: DEFAULT_SETTINGS, nowMs: Date.parse("2026-11-15T00:00:00.000Z"), activity: new InMemoryActivityTracker() };
    const result = evaluateWatchdog(f.store, input);
    expect(result).toContainEqual({ rule: "work_order_deadline", objectId: "due", version: 0, repeat: null });
    expect(result).toContainEqual({ rule: "budget_period", objectId: "due", version: Math.floor(Date.parse(order.updatedAt) / 1000), repeat: 2 });
    expect(find.mock.calls.filter(([collection]) => collection === "workOrders")).toHaveLength(0);
    expect(scalar).toHaveBeenCalledTimes(1);
    expect(costs).toHaveBeenCalledTimes(1);
    expect(sums).not.toHaveBeenCalled();
    find.mockClear(); scalar.mockClear(); costs.mockClear();
    f.projector.upsert("workOrders", { ...order, deadlineWarned: true, budget: { ...order.budget, reached: true } });
    const next = evaluateWatchdog(f.store, input);
    expect(next.some(fire => fire.rule === "work_order_deadline" || (fire.rule === "budget_period" && fire.objectId === "due"))).toBe(false);
    expect(find.mock.calls.filter(([collection]) => collection === "workOrders")).toHaveLength(0);
    expect(scalar).toHaveBeenCalledTimes(1);
    expect(costs).toHaveBeenCalledTimes(1);
    expect(sums).not.toHaveBeenCalled();
  });
});
