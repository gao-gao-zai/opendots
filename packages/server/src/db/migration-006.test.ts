// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 006（m3-spec 8.7）：记忆、用户档案、压缩的六张表和 memory_fts。
// 空库上跑完全部迁移；跑完 005、投影版本 4 的库（里程碑 2 的样子）跑 006，再按事件重建读模型（投影版本 4 → 5）：
// 旧的 Dot、会话、轮次补上里程碑 3 的默认值，新事件写进新表；表结构和新装的库一样。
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
const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NEW_TABLES = ["memories", "memory_usage", "memory_writes", "memory_repos", "user_profile", "dot_compactions", "memory_fts", "memory_fts_rows"];

/** 里程碑 2 的事件：旧实体里没有里程碑 3 的字段。 */
function strip<T extends object>(e: T, keys: readonly string[]): T {
  const out = { ...e } as Record<string, unknown>;
  for (const k of keys) delete out[k];
  return out as T;
}
const M2_EVENTS: EventBody[] = [
  { type: "dot.created", payload: strip(fx.dot(), ["compacting"]) },
  {
    type: "dot_session.started",
    payload: strip(fx.dotSession({ toolsetVersion: 2 }), ["compactionId", "parentSessionId", "seedCount", "contextTokensEstimated", "compactFailures"]),
  },
  { type: "dot.turn.updated", payload: strip(fx.dotTurn({ costUsd: 1, endedAt: T }), ["purpose"]) },
];
const M3_EVENTS: EventBody[] = [
  { type: "memory.updated", payload: fx.memory() },
  { type: "memory_usage.updated", payload: fx.memoryUsage() },
  { type: "memory_write.recorded", payload: fx.memoryWrite() },
  { type: "memory_repo.updated", payload: fx.memoryRepo() },
  { type: "user_profile.updated", payload: fx.userProfile() },
  { type: "memory_write.recorded", payload: fx.memoryWrite({ id: "mwr_p1", scope: "profile", memoryId: null, op: "profile", by: "user", byDotId: null, after: { body: "我是后端工程师。" } }) },
  { type: "dot_compaction.updated", payload: fx.dotCompaction() },
];

/** 放着 001–005 的迁移目录。 */
function migrationsUpTo5(): string {
  const dir = mkdtempSync(join(tmpdir(), "opendots-m006-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= 5)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

/** 只跑 001–005，造出里程碑 2 的库：里程碑 2 的事件、投影版本 4。 */
function m2Database(): Db {
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  expect(runMigrations(db, { dir: migrationsUpTo5() })).toHaveLength(5);
  let n = 0;
  for (const body of M2_EVENTS) appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
  db.run("INSERT INTO projection_meta (name, schema_version, last_sequence) VALUES (?, 4, ?)", PROJECTION_NAME, n);
  return db;
}

const tableNames = (db: Db) => db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);

describe("006_memory_compaction.sql", () => {
  it("空库跑完全部迁移：新表都在，memory_fts 用 trigram 分词，中文子串能搜到", () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    for (const t of NEW_TABLES) expect(tableNames(db), t).toContain(t);
    db.run("INSERT INTO memory_fts (memory_id, dot_id, title, description, body) VALUES ('mem_1', 'dot_1', '回复用中文', '用户的要求', '用户说过：回复一律用中文。')");
    expect(db.all("SELECT memory_id FROM memory_fts WHERE memory_fts MATCH '一律用中'")).toEqual([{ memory_id: "mem_1" }]);
    expect(db.all("SELECT memory_id FROM memory_fts WHERE memory_fts MATCH '英文回复'")).toEqual([]);
    // user_profile 只许一行 profile；CHECK 拦住别的值。
    expect(() => db.run("INSERT INTO user_profile (profile_id, rev, updated_at, payload_json) VALUES ('other', 0, NULL, '{}')")).toThrow();
    expect(() =>
      db.run("INSERT INTO memories (memory_id, dot_id, status, type, title, updated_at, payload_json) VALUES ('mem_x', 'dot_1', 'gone', 'fact', 't', 'x', '{}')"),
    ).toThrow();
  });

  it("里程碑 2 的库跑 006：新表建好、都是空的；再跑一遍什么都不做", () => {
    const db = m2Database();
    expect(runMigrations(db)).toEqual(["006_memory_compaction.sql", "007_agent_runtimes.sql", "008_process_owner_runtime.sql", "009_process_owner_dot.sql", "010_budget_schedules.sql", "011_api_tokens.sql", "012_platform_state.sql", "013_agent_execution_kind.sql", "014_skills_workflows.sql", "015_machines.sql", "016_builtin_runtime.sql", "017_approval_review_cost.sql", "018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    for (const t of NEW_TABLES) {
      expect(tableNames(db), t).toContain(t);
      expect(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)?.n, t).toBe(0);
    }
    expect(runMigrations(db)).toEqual([]);
  });

  it("启动时按事件重建读模型（投影版本 4 → 5）：旧实体补上默认值，新事件写进新表，和内存读模型一致", () => {
    const db = m2Database();
    runMigrations(db);
    let n = M2_EVENTS.length;
    for (const body of M3_EVENTS) appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
    expect(projectionMeta(db)?.schemaVersion).toBe(4);
    expect(PROJECTION_SCHEMA_VERSION).toBeGreaterThanOrEqual(5);
    expect(ensureProjections(db)).toBe(true);
    expect(projectionMeta(db)).toEqual({ schemaVersion: PROJECTION_SCHEMA_VERSION, lastSequence: n });
    expect(ensureProjections(db)).toBe(false);

    const store = new SqliteStore(db);
    const mem = new MemoryState();
    for (const body of [...M2_EVENTS, ...M3_EVENTS]) mem.applyEvent(body);

    expect(store.get("dots", "dot_1")?.compacting).toBe(false);
    expect(store.get("dotSessions", "dss_1")).toMatchObject({
      toolsetVersion: 2,
      compactionId: null,
      parentSessionId: null,
      seedCount: 0,
      contextTokensEstimated: false,
      compactFailures: 0,
    });
    expect(store.get("dotTurns", "dtn_1")?.purpose).toBe("batch");

    for (const c of ["dots", "dotSessions", "dotTurns", "memories", "memoryUsage", "memoryWrites", "memoryRepos", "userProfile", "dotCompactions"] as const) {
      expect(store.find(c, {}), c).toEqual(mem.find(c, {}));
    }
    expect(store.find("memories", { dotId: "dot_1", status: "live" }).map((m) => m.id)).toEqual(["mem_1"]);
    expect(store.find("memoryWrites", { scope: "profile" }).map((w) => w.id)).toEqual(["mwr_p1"]);
    expect(store.get("userProfile", "profile")?.rev).toBe(1);
    expect(db.all("SELECT memory_write_id, scope, rev, op, by_kind FROM memory_writes ORDER BY memory_write_id")).toEqual([
      { memory_write_id: "mwr_1", scope: "dot_1", rev: 1, op: "create", by_kind: "dot" },
      { memory_write_id: "mwr_p1", scope: "profile", rev: 1, op: "profile", by_kind: "user" },
    ]);
    expect(db.all("SELECT dot_compaction_id, dot_id, dot_session_id, trigger, status, cost_usd FROM dot_compactions")).toEqual([
      { dot_compaction_id: "dcp_1", dot_id: "dot_1", dot_session_id: "dss_1", trigger: "threshold", status: "saving_memory", cost_usd: 0 },
    ]);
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
