// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { TABLES } from "../store/tables.ts";
import { findSql } from "../store/where.ts";
import { openDatabase } from "./database.ts";
import { listMigrations, runMigrations } from "./migrate.ts";

it("从 025 升级后，按目标和 Agent 的生产查询保留完整历史并走索引", () => {
  const db = openDatabase(":memory:", { migrate: false });
  try {
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
    for (const m of listMigrations().filter(m => m.version <= 25)) {
      db.exec(readFileSync(m.path, "utf8"));
      db.run("INSERT INTO schema_migrations VALUES (?, ?, ?)", m.version, m.name, "2026-12-26T00:00:00Z");
    }
    const projector = new Projector(db);
    const store = new SqliteStore(db);
    const managed = { goalId: "g", goalTitle: "共享目标", revision: 1, scope: { kind: "materials" as const },
      criteria: [], dependsOn: [], paused: false, history: [] };
    projector.upsert("workOrders", fx.workOrder({ id: "c", managed }));
    projector.upsert("workOrders", fx.workOrder({ id: "b" }));
    projector.upsert("workOrders", fx.workOrder({ id: "a", dotId: "dot_2", managed: { ...managed, supersededBy: "c" } }));
    projector.upsert("processes", fx.process({ id: "p2" }));
    projector.upsert("processes", fx.process({ id: "p1", status: "exited" }));
    const rows = () => [
      store.find("workOrders", { "managed.goalId": "g" }).map(w => w.id),
      store.find("processes", { agentId: "ag_1" }).map(p => p.id),
    ];
    expect(rows()).toEqual([["a", "c"], ["p1", "p2"]]);
    expect(runMigrations(db)).toEqual(["026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(runMigrations(db)).toEqual([]);
    expect(rows()).toEqual([["a", "c"], ["p1", "p2"]]);
    // 027 backfills current rows only, with the same transaction boundary as the source order.
    const summaries = () => db.all("SELECT work_order_id, goal_title FROM current_order_summaries ORDER BY work_order_id");
    expect(summaries()).toEqual([{ work_order_id: "c", goal_title: managed.goalTitle }]);
    expect(() => db.tx(() => {
      projector.upsert("workOrders", fx.workOrder({ id: "c", managed: { ...managed, supersededBy: "a" } }));
      expect(summaries()).toEqual([]);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(summaries()).toEqual([{ work_order_id: "c", goal_title: managed.goalTitle }]);
    for (const [q, index] of [
      [findSql(TABLES.workOrders, { "managed.goalId": "g" }), "work_orders_by_goal"],
      [findSql(TABLES.processes, { agentId: "ag_1" }), "processes_by_agent"],
    ] as const) {
      const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q.sql, ...q.params).map(r => r.detail).join(" ");
      expect(plan).toContain(index);
      expect(plan).not.toContain("TEMP B-TREE");
    }
    projector.upsert("workOrders", fx.workOrder({ id: "c", managed: { ...managed, goalId: "moved" } }));
    projector.upsert("processes", fx.process({ id: "p2", agentId: "ag_2" }));
    expect(rows()).toEqual([["a"], ["p1"]]);
  } finally { db.close(); }
});
