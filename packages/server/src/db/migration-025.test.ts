// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { openDatabase } from "./database.ts";
import { listMigrations, runMigrations } from "./migrate.ts";

it("从 024 增加任务单索引，保留历史顺序、同时间的单号次序和范围边界", () => {
  const db = openDatabase(":memory:", { migrate: false });
  try {
    const t = "2026-11-15T00:00:00.000Z";
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
    for (const m of listMigrations().filter((m) => m.version <= 24)) {
      db.exec(readFileSync(m.path, "utf8"));
      db.run("INSERT INTO schema_migrations VALUES (?, ?, ?)", m.version, m.name, t);
    }
    const projector = new Projector(db);
    const store = new SqliteStore(db);
    for (const id of ["z", "c", "a", "b"]) {
      projector.upsert("workOrders", fx.workOrder({
        id, dotId: id === "c" ? "other" : "dot_1", updatedAt: id === "z" ? "2026-11-14T00:00:00.000Z" : t,
      }));
    }
    const recent = (where: { dotId?: string }) =>
      store.find("workOrders", where, { orderBy: "updatedAt", desc: true, limit: 2 }).map((w) => w.id);
    const check = () => {
      expect(recent({})).toEqual(["c", "b"]);
      expect(recent({ dotId: "dot_1" })).toEqual(["b", "a"]);
      expect(store.count("workOrders", {})).toBe(4);
    };
    check();
    expect(runMigrations(db)).toEqual(["025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(runMigrations(db)).toEqual([]);
    check();
    projector.upsert("workOrders", fx.workOrder({ id: "z", dotId: "dot_1", updatedAt: "2026-11-16T00:00:00.000Z" }));
    expect(recent({ dotId: "dot_1" })).toEqual(["z", "b"]);
  } finally {
    db.close();
  }
});
