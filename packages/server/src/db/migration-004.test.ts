// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 004：拿跑完 003 的库跑 004，三个按开始时间取的索引建好、列对，旧数据不动；只加索引，读模型不用重建。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROJECTION_NAME, PROJECTION_SCHEMA_VERSION, ensureProjections } from "../store/projector.ts";
import { openDatabase, type Db } from "./database.ts";
import { MIGRATIONS_DIR, listMigrations, runMigrations } from "./migrate.ts";

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 只跑到 003、读模型是当前投影版本的库，里面有几行会话、轮次、信息搜集（没有对应的事件：重建的话就没了）。 */
function m3Database(): Db {
  const dir = mkdtempSync(join(tmpdir(), "opendots-m004-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= 3)) copyFileSync(join(MIGRATIONS_DIR, m.name), join(dir, m.name));
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  expect(runMigrations(db, { dir })).toEqual(["001_init.sql", "002_command_config_run_on.sql", "003_chief_dot.sql"]);
  db.run("INSERT INTO dot_sessions (dot_session_id, dot_id, status, nonce, system_prompt, tools_json, started_at, payload_json) VALUES ('dss_1', 'dot_1', 'active', 'n', 's', '[]', 'T1', '{}')");
  db.run("INSERT INTO dot_turns (dot_turn_id, dot_session_id, started_at, cost_usd, payload_json) VALUES ('dtn_1', 'dss_1', 'T2', 0.5, '{}')");
  db.run("INSERT INTO info_tasks (info_task_id, dot_id, mode, status, created_at, started_at, updated_at, payload_json) VALUES ('inf_1', 'dot_1', 'web', 'running', 'T1', 'T2', 'T2', '{}')");
  db.run("INSERT INTO projection_meta (name, schema_version, last_sequence) VALUES (?, ?, 0)", PROJECTION_NAME, PROJECTION_SCHEMA_VERSION);
  return db;
}

const indexColumns = (db: Db, index: string) => db.all<{ name: string }>(`PRAGMA index_info(${index})`).map((r) => r.name);

describe("004_day_cost_indexes.sql", () => {
  it("跑完 003 的库跑 004：三个索引的列对；原来的索引和数据都在；再跑一遍什么都不做", () => {
    const db = m3Database();
    expect(runMigrations(db)).toEqual(["004_day_cost_indexes.sql"]);
    expect(indexColumns(db, "dot_sessions_by_dot")).toEqual(["dot_id", "started_at", "dot_session_id"]);
    expect(indexColumns(db, "dot_turns_by_session_started")).toEqual(["dot_session_id", "started_at", "dot_turn_id"]);
    expect(indexColumns(db, "info_tasks_by_dot_started")).toEqual(["dot_id", "started_at", "info_task_id"]);
    expect(indexColumns(db, "dot_turns_by_session")).toEqual(["dot_session_id", "started_at"]);
    expect(indexColumns(db, "info_tasks_by_dot")).toEqual(["dot_id", "status"]);
    for (const t of ["dot_sessions", "dot_turns", "info_tasks"]) expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM ${t}`)?.n, t).toBe(1);
    expect(runMigrations(db)).toEqual([]);
  });

  it("只加索引：投影版本不变，跑完 004 启动时不重建读模型，读模型里的行还在", () => {
    const db = m3Database();
    runMigrations(db);
    expect(ensureProjections(db)).toBe(false);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM dot_sessions")?.n).toBe(1);
  });
});
