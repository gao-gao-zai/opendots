// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 004（长期运行的索引）：拿跑完 003、投影版本 2 的库跑 004：新列、新索引在，旧行还在（新列先是 NULL）；
// 启动时按事件重建读模型，新列从实体填好，按新列的查询和内存读模型一致；表结构和新装的库一样。
// 004 本身只在放着 001–004 的目录上跑（之后的迁移另有测试，比如 005 改了 004 建的 info_tasks_by_dot_started）；
// 重建和表结构这两条跟着跑完全部迁移，升级上来的库就是这样。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventBody } from "@opendots/contracts";
import { MemoryState } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { PROJECTION_NAME, PROJECTION_SCHEMA_VERSION, ensureProjections, projectionMeta } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { openDatabase, type Db } from "./database.ts";
import { defaultMigrationsDir, listMigrations, runMigrations } from "./migrate.ts";

const T = "2026-11-15T00:00:00.000Z";
const T2 = "2026-11-15T01:00:00.000Z";
const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const EVENTS: EventBody[] = [
  { type: "dot.created", payload: fx.dot() },
  { type: "dot.created", payload: fx.dot({ id: "dot_c", name: "chief", role: "chief", projectIds: [], currentSessionId: null }) },
  { type: "dot_session.started", payload: fx.dotSession() },
  { type: "dot.turn.updated", payload: fx.dotTurn({ id: "dtn_1", costUsd: 0.5, endedAt: T }) },
  { type: "dot.turn.updated", payload: fx.dotTurn({ id: "dtn_2", startedAt: T2 }) },
  { type: "work_order.updated", payload: fx.workOrder({ id: "wo_1", origin: "dot", issuerDotId: "dot_c", status: "completed" }) },
  { type: "work_order.updated", payload: fx.workOrder({ id: "wo_2", origin: "dot", issuerDotId: "dot_c", basedOnWorkOrderId: "wo_1", createdAt: T2 }) },
  { type: "agent.updated", payload: fx.agent({ status: "archived" }) },
];

/** 放着 001–upTo 的迁移目录。 */
function migrationsUpTo(upTo: number): string {
  const dir = mkdtempSync(join(tmpdir(), "opendots-m004-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= upTo)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

/** 只跑 001–003，造出 004 之前的库：事件、读模型（003 的列）、投影版本 2。 */
function m2Database(): Db {
  const dir = migrationsUpTo(3);
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  expect(runMigrations(db, { dir })).toEqual(["001_init.sql", "002_command_config_run_on.sql", "003_chief_dot.sql"]);
  let n = 0;
  for (const body of EVENTS) appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
  // 003 形状的读模型：dot_turns 没有 dot_id，work_orders 没有 created_at、based_on_work_order_id。
  for (const t of [fx.dotTurn({ id: "dtn_1", costUsd: 0.5, endedAt: T }), fx.dotTurn({ id: "dtn_2", startedAt: T2 })]) {
    db.run(
      "INSERT INTO dot_turns (dot_turn_id, dot_session_id, started_at, ended_at, cost_usd, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
      t.id, t.sessionId, t.startedAt, t.endedAt, t.costUsd, JSON.stringify(t),
    );
  }
  const wo = fx.workOrder({ id: "wo_1", origin: "dot", issuerDotId: "dot_c", status: "completed" });
  db.run(
    "INSERT INTO work_orders (work_order_id, dot_id, status, origin, updated_at, issuer_dot_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    wo.id, wo.dotId, wo.status, wo.origin, T, wo.issuerDotId, JSON.stringify(wo),
  );
  db.run("INSERT INTO projection_meta (name, schema_version, last_sequence) VALUES (?, 2, ?)", PROJECTION_NAME, n);
  return db;
}

const columns = (db: Db, table: string) => db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);
const indexes = (db: Db, table: string) =>
  db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name", table);

describe("004_history_indexes.sql", () => {
  it("跑完 003 的库跑 004：新列和索引在，旧行还在、新列先是 NULL", () => {
    const db = m2Database();
    const upTo4 = migrationsUpTo(4);
    expect(runMigrations(db, { dir: upTo4 })).toEqual(["004_history_indexes.sql"]);
    expect(columns(db, "dot_turns")).toContain("dot_id");
    expect(columns(db, "work_orders")).toEqual(expect.arrayContaining(["created_at", "based_on_work_order_id"]));
    const names = (t: string) => indexes(db, t).map((i) => i.name);
    expect(names("dot_turns")).toEqual(expect.arrayContaining(["dot_turns_by_dot", "dot_turns_by_session"]));
    expect(names("info_tasks")).toContain("info_tasks_by_dot_started");
    expect(names("work_orders")).toEqual(
      expect.arrayContaining(["work_orders_by_based_on", "work_orders_by_dedupe", "work_orders_by_dot", "work_orders_by_issuer", "work_orders_by_issuer_created", "work_orders_by_status"]),
    );
    expect(names("agents")).toEqual(expect.arrayContaining(["agents_by_dot", "agents_by_status", "agents_by_work_order"]));
    // 重建的两个索引换成了带排序列的。
    expect(indexes(db, "work_orders").find((i) => i.name === "work_orders_by_dedupe")?.sql).toContain("issuer_dot_id, dedupe_key, created_at, work_order_id");
    expect(indexes(db, "agents").find((i) => i.name === "agents_by_work_order")?.sql).toContain("work_order_id, status");
    expect(db.all("SELECT dot_turn_id, dot_id FROM dot_turns ORDER BY dot_turn_id")).toEqual([
      { dot_turn_id: "dtn_1", dot_id: null },
      { dot_turn_id: "dtn_2", dot_id: null },
    ]);
    expect(db.get("SELECT created_at, based_on_work_order_id FROM work_orders WHERE work_order_id = 'wo_1'")).toEqual({ created_at: null, based_on_work_order_id: null });
    // 日花费按 Dot 和开始时间的范围查（core 的 dotCostOnDay）只要这两个索引的前两列。
    const indexColumns = (index: string) => db.all<{ name: string }>(`PRAGMA index_info(${index})`).map((r) => r.name);
    expect(indexColumns("dot_turns_by_dot")).toEqual(["dot_id", "started_at", "dot_turn_id"]);
    expect(indexColumns("info_tasks_by_dot_started")).toEqual(["dot_id", "started_at"]);
    // 再跑一遍什么都不做。
    expect(runMigrations(db, { dir: upTo4 })).toEqual([]);
  });

  it("启动时按事件重建读模型（投影版本 2 → 现在的版本）：新列填好，按新列查和内存读模型一致", () => {
    const db = m2Database();
    runMigrations(db);
    expect(projectionMeta(db)?.schemaVersion).toBe(2);
    expect(PROJECTION_SCHEMA_VERSION).toBeGreaterThanOrEqual(3);
    expect(ensureProjections(db)).toBe(true);
    expect(projectionMeta(db)).toEqual({ schemaVersion: PROJECTION_SCHEMA_VERSION, lastSequence: EVENTS.length });
    expect(ensureProjections(db)).toBe(false);

    expect(db.all("SELECT dot_turn_id, dot_id FROM dot_turns ORDER BY dot_turn_id")).toEqual([
      { dot_turn_id: "dtn_1", dot_id: "dot_1" },
      { dot_turn_id: "dtn_2", dot_id: "dot_1" },
    ]);
    expect(db.all("SELECT work_order_id, created_at, based_on_work_order_id FROM work_orders ORDER BY work_order_id")).toEqual([
      { work_order_id: "wo_1", created_at: T, based_on_work_order_id: null },
      { work_order_id: "wo_2", created_at: T2, based_on_work_order_id: "wo_1" },
    ]);

    const store = new SqliteStore(db);
    const mem = new MemoryState();
    for (const body of EVENTS) mem.applyEvent(body);
    const same = <C extends "dotTurns" | "workOrders">(c: C, where: Record<string, unknown>, opts?: Record<string, unknown>) =>
      expect(store.find(c, where as never, opts as never)).toEqual(mem.find(c, where as never, opts as never));
    same("dotTurns", { dotId: "dot_1", startedAt: { gte: T, lt: T2 } });
    same("dotTurns", { dotId: "dot_1" }, { orderBy: "startedAt", desc: true, limit: 1 });
    same("workOrders", { basedOnWorkOrderId: ["wo_1"] });
    same("workOrders", { issuerDotId: "dot_c" }, { orderBy: "createdAt", desc: true, limit: 1 });
    expect(store.find("dotTurns", { dotId: "dot_1", startedAt: { gte: T, lt: T2 } }).map((t) => t.id)).toEqual(["dtn_1"]);
  });

  it("升级上来的库和新装的库表结构一样", () => {
    const up = m2Database();
    runMigrations(up);
    const fresh = openDatabase(":memory:");
    dbs.push(fresh);
    const schemaOf = (db: Db) =>
      db.all<{ type: string; name: string; sql: string }>("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name <> 'schema_migrations' ORDER BY type, name");
    expect(schemaOf(up)).toEqual(schemaOf(fresh));
  });
});
