// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 010（m5-spec 13.4）：agent_turns 加归属和花费的列、两个覆盖索引；requests 整表重建，kind 加 schedule_request；
// 新表 scheduled_tasks。跑完 009 的库跑 010：老的轮次和请求原样留着，新列为空；新的 CHECK 认新值、拦住不认识的；
// 汇总查询走覆盖索引；再跑一遍什么都不做。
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

function migrationsUpTo(version: number): string {
  const dir = mkdtempSync(join(tmpdir(), "opendots-m010-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= version)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

const insertRequest = (db: Db, id: string, kind: string) =>
  db.run(
    "INSERT INTO requests (request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json) VALUES (?, NULL, 'dot_a', ?, 'pending', 'platform', 'T', NULL, '{}')",
    id,
    kind,
  );

const insertSchedule = (db: Db, id: string, status: string) =>
  db.run(
    "INSERT INTO scheduled_tasks (schedule_id, dot_id, status, next_run_at, updated_at, payload_json) VALUES (?, 'dot_a', ?, '2026-11-20T01:00:00.000Z', 'T', '{}')",
    id,
    status,
  );

function plan(db: Db, sql: string): string {
  return db
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .map((r) => r.detail)
    .join("\n");
}

describe("010_budget_schedules.sql", () => {
  it("跑完 009 的库跑 010：老数据原样留着，新列为空；requests 认 schedule_request；scheduled_tasks 的状态有 CHECK", () => {
    const db = openDatabase(":memory:", { migrate: false });
    dbs.push(db);
    runMigrations(db, { dir: migrationsUpTo(9) });
    db.run(
      "INSERT INTO agent_turns (turn_id, agent_id, ordinal, status, native_turn_id, checkpoint_commit, started_at, completed_at, payload_json) VALUES ('agt_1:1', 'agt_1', 1, 'completed', NULL, NULL, 'T1', 'T2', '{}')",
    );
    insertRequest(db, "req_old", "dot_proposal");
    expect(() => insertRequest(db, "req_s0", "schedule_request")).toThrow();

    expect(runMigrations(db, { dir: migrationsUpTo(10) })).toEqual(["010_budget_schedules.sql"]);
    expect(db.get("SELECT turn_id, dot_id, work_order_id, cost_usd, cost_source FROM agent_turns")).toEqual({
      turn_id: "agt_1:1",
      dot_id: null,
      work_order_id: null,
      cost_usd: null,
      cost_source: null,
    });
    expect(db.all("SELECT request_id AS id, kind FROM requests")).toEqual([{ id: "req_old", kind: "dot_proposal" }]);
    insertRequest(db, "req_s1", "schedule_request");
    expect(() => insertRequest(db, "req_bad", "nobody")).toThrow();
    // requests_pending 索引重建了
    expect(db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'requests_pending'")).toEqual({ name: "requests_pending" });

    for (const s of ["active", "paused", "ended", "deleted"]) insertSchedule(db, `sch_${s}`, s);
    expect(() => insertSchedule(db, "sch_bad", "running")).toThrow();
    expect(runMigrations(db, { dir: migrationsUpTo(10) })).toEqual([]);
  });

  it("按 Dot 和开始时间、按任务单汇总花费都只读索引；到点的定时任务按 (status, next_run_at) 找", () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    expect(plan(db, "SELECT SUM(cost_usd) FROM agent_turns WHERE dot_id = 'dot_a' AND started_at >= '2026-11-19'")).toContain(
      "COVERING INDEX agent_turns_by_dot_started",
    );
    expect(plan(db, "SELECT SUM(cost_usd) FROM agent_turns WHERE work_order_id = 'wo_1'")).toContain("COVERING INDEX agent_turns_by_work_order");
    expect(plan(db, "SELECT schedule_id FROM scheduled_tasks WHERE status = 'active' AND next_run_at <= '2026-11-20' ORDER BY next_run_at")).toContain(
      "scheduled_tasks_due",
    );
    expect(plan(db, "SELECT COUNT(*) FROM scheduled_tasks WHERE dot_id = 'dot_a' AND status = 'active'")).toContain("scheduled_tasks_by_dot");
  });

  it("空库跑完全部迁移，requests、agent_turns 的表结构和跑完 009 再跑后面的一样", () => {
    const fresh = openDatabase(":memory:");
    const upgraded = openDatabase(":memory:", { migrate: false });
    dbs.push(fresh, upgraded);
    runMigrations(upgraded, { dir: migrationsUpTo(9) });
    runMigrations(upgraded);
    const sql = (db: Db, name: string) => db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = ?", name)?.sql;
    for (const name of ["requests", "agent_turns", "scheduled_tasks", "requests_pending", "agent_turns_by_dot_started", "scheduled_tasks_due"]) {
      expect(sql(upgraded, name), name).toBe(sql(fresh, name));
    }
    expect(sql(fresh, "requests")).toContain("'schedule_request'");
  });
});
