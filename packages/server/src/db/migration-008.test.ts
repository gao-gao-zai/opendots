// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 008（第 15 节第 15 条）：processes.owner_kind 加 'runtime'（检测外部智能体条目的短命进程也登记，崩溃后重启时按记录清理）。
// 跑完 007 的库跑 008：表重建，已有的进程记录原样留着；新的 CHECK 认 runtime，照样拦住不认识的值；再跑一遍什么都不做。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "./database.ts";
import { defaultMigrationsDir, listMigrations, runMigrations } from "./migrate.ts";

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function migrationsUpTo7(): string {
  const dir = mkdtempSync(join(tmpdir(), "opendots-m008-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= 7)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

const insert = (db: Db, id: string, ownerKind: string, status = "running") =>
  db.run(
    "INSERT INTO processes (process_id, owner_kind, owner_id, agent_id, generation, pid, started_at_os, command_line, container, status, updated_at, payload_json) VALUES (?, ?, 'own', NULL, 0, 42, 'T', 'dsh', 'pgid:42', ?, 'T', '{}')",
    id,
    ownerKind,
    status,
  );

describe("008_process_owner_runtime.sql", () => {
  it("跑完 007 的库跑 008：老记录原样留着，认 runtime，不认识的照样拦住；再跑一遍什么都不做", () => {
    const db = openDatabase(":memory:", { migrate: false });
    dbs.push(db);
    runMigrations(db, { dir: migrationsUpTo7() });
    insert(db, "prc_old", "agent");
    expect(() => insert(db, "prc_rt0", "runtime")).toThrow();
    expect(runMigrations(db)).toEqual(["008_process_owner_runtime.sql", "009_process_owner_dot.sql", "010_budget_schedules.sql", "011_api_tokens.sql", "012_platform_state.sql", "013_agent_execution_kind.sql", "014_skills_workflows.sql", "015_machines.sql", "016_builtin_runtime.sql", "017_approval_review_cost.sql", "018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(db.all("SELECT process_id AS id, owner_kind AS k, status FROM processes")).toEqual([{ id: "prc_old", k: "agent", status: "running" }]);
    insert(db, "prc_rt1", "runtime");
    expect(() => insert(db, "prc_bad", "nobody")).toThrow();
    expect(() => insert(db, "prc_bad2", "runtime", "zombie")).toThrow();
    expect(runMigrations(db)).toEqual([]);
  });

  it("空库跑完全部迁移，表结构和跑完 007 再跑 008 的一样", () => {
    const fresh = openDatabase(":memory:");
    const upgraded = openDatabase(":memory:", { migrate: false });
    dbs.push(fresh, upgraded);
    runMigrations(upgraded, { dir: migrationsUpTo7() });
    runMigrations(upgraded);
    const sql = (db: Db) => db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'processes'")?.sql;
    expect(sql(upgraded)).toBe(sql(fresh));
    expect(sql(fresh)).toContain("'runtime'");
  });
});
