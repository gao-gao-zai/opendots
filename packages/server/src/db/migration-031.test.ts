// SPDX-License-Identifier: GPL-3.0-or-later
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { listMigrations } from "./migrate.ts";
import { Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";

describe("031 single scalar projection", () => {
  it("030旧库回填提醒与预算、保留当前摘要并支持重开/重建；旧迁移集拒绝新库且备份可恢复", () => {
    const root = mkdtempSync(join(tmpdir(), "od-m031-")), legacyDir = join(root, "legacy");
    mkdirSync(legacyDir);
    for (const migration of listMigrations().filter(m => m.version <= 30)) copyFileSync(migration.path, join(legacyDir, migration.name));
    const file = join(root, "current.sqlite"), backup = join(root, "backup.sqlite");
    const order = fx.workOrder({ id: "current", status: "submitted", origin: "dot", deadlineWarned: true,
      unacceptedWarned: true, budget: { costUsd: 0.01, warned: true, reached: false },
      managed: { goalId: "goal", goalTitle: "goal", revision: 1, scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] } });
    let before: unknown;
    try {
      const old = openDatabase(file, { migrationsDir: legacyDir });
      try {
        new Projector(old).apply(appendEvent(old, { eventId: "evt_m031", commandId: null, occurredAt: order.updatedAt,
          body: { type: "work_order.updated", payload: order } }));
        before = old.all("SELECT * FROM current_order_summaries");
      } finally { old.close(); }
      copyFileSync(file, backup);
      for (let round = 0; round < 2; round++) {
        const db = openDatabase(file);
        try {
          const store = new SqliteStore(db), projector = new Projector(db);
          expect(db.get("SELECT type FROM sqlite_master WHERE name='current_order_summaries'")).toEqual({ type: "view" });
          expect(db.all("SELECT * FROM current_order_summaries")).toEqual(before);
          expect(store.watchdogWorkOrders()).toEqual([expect.objectContaining({ id: order.id, budget: order.budget,
            deadlineWarned: true, unacceptedWarned: true })]);
          expect(() => db.tx(() => { projector.upsert("workOrders", { ...order, budget: { costUsd: 99, warned: false, reached: false } }); throw Error("rollback"); })).toThrow("rollback");
          expect(store.watchdogWorkOrders()[0]!.budget).toEqual(order.budget);
          // Explicit target columns remain valid when the projection gains columns.
          db.run("INSERT INTO all_order_summaries (work_order_id,dot_id,origin,status,updated_at,config_candidate,current,stall_count,stall_level,paused,progress_total,progress_done) VALUES ('orphan','dot_1','user','working',?,0,1,0,0,0,0,0)", order.updatedAt);
          expect(rebuildProjections(db)).toBe(1);
          expect(store.get("workOrders", order.id)).toEqual(order);
          expect(store.watchdogWorkOrders().map(row => row.id)).toEqual([order.id]);
          expect(db.all("SELECT * FROM current_order_summaries")).toEqual(before);
          const inbox = "FROM current_order_summaries t WHERE t.inbox_group IS NOT NULL";
          const plan = (query: string) => db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query)
            .map(row => row.detail).join(" ");
          expect(plan("SELECT count(*) " + inbox)).toContain("COVERING INDEX summary_creation");
          const page = plan("SELECT t.work_order_id, t.dot_id " + inbox +
            " ORDER BY t.created_at DESC, t.work_order_id ASC LIMIT 41");
          expect(page).toContain("INDEX summary_creation");
          expect(page).not.toContain("TEMP B-TREE");
          expect(db.get("PRAGMA synchronous")).toEqual({ synchronous: 2 });
          expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
        } finally { db.close(); }
      }
      expect(() => openDatabase(file, { migrationsDir: legacyDir })).toThrow(/数据库比程序新/);
      const restored = openDatabase(backup, { migrationsDir: legacyDir });
      try {
        expect(restored.get("SELECT max(version) AS version FROM schema_migrations")).toEqual({ version: 30 });
        expect(new SqliteStore(restored).get("workOrders", order.id)).toEqual(order);
      } finally { restored.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("031失败整体回滚，030实体表与触发器可重试升级", () => {
    const db = openDatabase(":memory:", { migrate: false });
    try {
      for (const migration of listMigrations().filter(m => m.version <= 30)) db.exec(readFileSync(migration.path, "utf8"));
      const projector = new Projector(db), order = fx.workOrder({ status: "working" });
      projector.upsert("workOrders", order);
      const migration = listMigrations().find(m => m.version === 31)!;
      expect(migration.name).toBe("031_watchdog_scalar_projection.sql");
      expect(() => db.tx(() => { db.exec(readFileSync(migration.path, "utf8")); throw Error("forced failure"); })).toThrow("forced failure");
      expect(db.get("SELECT type FROM sqlite_master WHERE name='current_order_summaries'")).toEqual({ type: "table" });
      expect(db.all<{ name: string }>("PRAGMA table_info(all_order_summaries)").map(row => row.name)).not.toContain("budget_usd");
      projector.upsert("workOrders", { ...order, title: "after rollback" });
      db.tx(() => db.exec(readFileSync(migration.path, "utf8")));
      expect(new SqliteStore(db).watchdogWorkOrders()[0]!.id).toBe(order.id);
    } finally { db.close(); }
  });
});
