// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 005（日花费只对花费求和，第三轮审查 storage-1）：拿跑完 004、投影版本 3 的库跑 005：info_tasks 有了 cost_usd 列，
// 旧行先是 NULL（不回填）；info_tasks_by_dot_started 换成带花费的覆盖索引。启动时按事件重建读模型（投影版本 3 → 4），
// cost_usd 从 usage.costUsd 填好，SQLite 上求和和内存读模型一致；表结构和新装的库一样。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyInfoUsage, type EventBody } from "@opendots/contracts";
import { MemoryState, dotCostOnDay } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { PROJECTION_NAME, PROJECTION_SCHEMA_VERSION, ensureProjections, projectionMeta } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { openDatabase, type Db } from "./database.ts";
import { defaultMigrationsDir, listMigrations, runMigrations } from "./migrate.ts";

const T = "2026-11-15T00:00:00.000Z";
const T2 = "2026-11-15T01:00:00.000Z";
const DAY = { from: T, to: "2026-11-16T00:00:00.000Z" };
const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const usage = (costUsd: number) => ({ ...emptyInfoUsage(), costUsd });
const RESULT = { summary: "结论".repeat(1000), findings: [], sources: [], gaps: [], submitted: true, truncated: false };
const INFOS = [
  fx.infoTask({ id: "inf_1", status: "completed", startedAt: T, completedAt: T2, result: RESULT, usage: usage(0.25) }),
  fx.infoTask({ id: "inf_2", status: "running", startedAt: T2, usage: usage(0.5) }),
  fx.infoTask({ id: "inf_3", status: "queued", startedAt: null, usage: usage(0) }),
  fx.infoTask({ id: "inf_4", dotId: "dot_2", status: "completed", startedAt: T2, completedAt: T2, usage: usage(4) }),
];
const EVENTS: EventBody[] = [
  { type: "dot.created", payload: fx.dot() },
  { type: "dot_session.started", payload: fx.dotSession() },
  { type: "dot.turn.updated", payload: fx.dotTurn({ id: "dtn_1", costUsd: 1, endedAt: T }) },
  ...INFOS.map((t): EventBody => ({ type: "info_task.updated", payload: t })),
];

/** 放着 001–004 的迁移目录。 */
function migrationsUpTo4(): string {
  const dir = mkdtempSync(join(tmpdir(), "opendots-m005-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= 4)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

/** 只跑 001–004，造出 005 之前的库：事件、读模型（004 的列，info_tasks 没有 cost_usd）、投影版本 3。 */
function m004Database(): Db {
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  expect(runMigrations(db, { dir: migrationsUpTo4() })).toEqual(["001_init.sql", "002_command_config_run_on.sql", "003_chief_dot.sql", "004_history_indexes.sql"]);
  let n = 0;
  for (const body of EVENTS) appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
  for (const t of INFOS) {
    db.run(
      "INSERT INTO info_tasks (info_task_id, dot_id, work_order_id, mode, status, dedupe_key, created_at, started_at, completed_at, updated_at, payload_json) VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?)",
      t.id, t.dotId, t.mode, t.status, t.createdAt, t.startedAt, t.completedAt, t.updatedAt, JSON.stringify(t),
    );
  }
  db.run("INSERT INTO projection_meta (name, schema_version, last_sequence) VALUES (?, 3, ?)", PROJECTION_NAME, n);
  return db;
}

const columns = (db: Db, table: string) => db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);
const indexColumns = (db: Db, index: string) => db.all<{ name: string }>(`PRAGMA index_info(${index})`).map((r) => r.name);

describe("005_info_task_cost.sql", () => {
  it("跑完 004 的库跑 005：info_tasks 有了 cost_usd、旧行先是 NULL；按 Dot 和开始时间的索引带上了花费", () => {
    const db = m004Database();
    expect(indexColumns(db, "info_tasks_by_dot_started")).toEqual(["dot_id", "started_at"]);
    // 006 只加新表，跟着一起跑（见 migration-006.test.ts）。
    expect(runMigrations(db)).toEqual(["005_info_task_cost.sql", "006_memory_compaction.sql", "007_agent_runtimes.sql", "008_process_owner_runtime.sql", "009_process_owner_dot.sql", "010_budget_schedules.sql", "011_api_tokens.sql", "012_platform_state.sql", "013_agent_execution_kind.sql", "014_skills_workflows.sql", "015_machines.sql", "016_builtin_runtime.sql", "017_approval_review_cost.sql", "018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(columns(db, "info_tasks")).toContain("cost_usd");
    expect(db.all("SELECT info_task_id, cost_usd FROM info_tasks ORDER BY info_task_id")).toEqual(INFOS.map((t) => ({ info_task_id: t.id, cost_usd: null })));
    expect(indexColumns(db, "info_tasks_by_dot_started")).toEqual(["dot_id", "started_at", "cost_usd"]);
    // 别的索引不动。
    expect(indexColumns(db, "info_tasks_by_dot")).toEqual(["dot_id", "status"]);
    expect(indexColumns(db, "dot_turns_by_dot")).toEqual(["dot_id", "started_at", "dot_turn_id"]);
    // 再跑一遍什么都不做。
    expect(runMigrations(db)).toEqual([]);
  });

  it("启动时按事件重建读模型（投影版本 3 → 4）：cost_usd 从 usage.costUsd 填好，求和和内存读模型一致", () => {
    const db = m004Database();
    runMigrations(db);
    expect(projectionMeta(db)?.schemaVersion).toBe(3);
    expect(PROJECTION_SCHEMA_VERSION).toBeGreaterThanOrEqual(4);
    expect(ensureProjections(db)).toBe(true);
    expect(projectionMeta(db)).toEqual({ schemaVersion: PROJECTION_SCHEMA_VERSION, lastSequence: EVENTS.length });
    expect(ensureProjections(db)).toBe(false);
    expect(db.all("SELECT info_task_id, cost_usd FROM info_tasks ORDER BY info_task_id")).toEqual(INFOS.map((t) => ({ info_task_id: t.id, cost_usd: t.usage.costUsd })));

    const store = new SqliteStore(db);
    const mem = new MemoryState();
    for (const body of EVENTS) mem.applyEvent(body);
    for (const where of [{ dotId: "dot_1", startedAt: { gte: DAY.from, lt: DAY.to } }, { dotId: "dot_1" }, {}, { status: "completed" as const }]) {
      expect(store.sum("infoTasks", "usage.costUsd", where), JSON.stringify(where)).toBeCloseTo(mem.sum("infoTasks", "usage.costUsd", where), 12);
    }
    expect(store.sum("infoTasks", "usage.costUsd", { dotId: "dot_1", startedAt: { gte: DAY.from, lt: DAY.to } })).toBeCloseTo(0.75, 12);
    expect(dotCostOnDay(store, "dot_1", DAY)).toBeCloseTo(1.75, 12);
    expect(dotCostOnDay(store, "dot_1", DAY)).toBeCloseTo(dotCostOnDay(mem, "dot_1", DAY), 12);
  });

  it("升级上来的库和新装的库表结构一样", () => {
    const up = m004Database();
    runMigrations(up);
    const fresh = openDatabase(":memory:");
    dbs.push(fresh);
    const schemaOf = (db: Db) =>
      db.all<{ type: string; name: string; sql: string }>("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name <> 'schema_migrations' ORDER BY type, name");
    expect(schemaOf(up)).toEqual(schemaOf(fresh));
  });
});
