// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 009（m5-spec 13.4）：processes.owner_kind 加 'dot'（外部大脑的 Dot 的大脑进程也登记，崩溃后重启时按记录清理）。
// 跑完 008 的库跑 009：表重建，已有的进程记录原样留着；新的 CHECK 认 dot，照样拦住不认识的值；再跑一遍什么都不做。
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
  const dir = mkdtempSync(join(tmpdir(), "opendots-m009-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= version)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

const insert = (db: Db, id: string, ownerKind: string, status = "running") =>
  db.run(
    "INSERT INTO processes (process_id, owner_kind, owner_id, agent_id, generation, pid, started_at_os, command_line, container, status, updated_at, payload_json) VALUES (?, ?, 'own', NULL, 0, 42, 'T', 'codex app-server', 'pgid:42', ?, 'T', '{}')",
    id,
    ownerKind,
    status,
  );

describe("009_process_owner_dot.sql", () => {
  it("跑完 008 的库跑 009：老记录原样留着，认 dot，不认识的照样拦住；再跑一遍什么都不做", () => {
    const db = openDatabase(":memory:", { migrate: false });
    dbs.push(db);
    runMigrations(db, { dir: migrationsUpTo(8) });
    insert(db, "prc_old", "runtime");
    insert(db, "prc_old2", "agent", "exited");
    expect(() => insert(db, "prc_dot0", "dot")).toThrow();
    expect(runMigrations(db, { dir: migrationsUpTo(9) })).toEqual(["009_process_owner_dot.sql"]);
    expect(db.all("SELECT process_id AS id, owner_kind AS k, status FROM processes ORDER BY process_id")).toEqual([
      { id: "prc_old", k: "runtime", status: "running" },
      { id: "prc_old2", k: "agent", status: "exited" },
    ]);
    insert(db, "prc_dot1", "dot");
    expect(() => insert(db, "prc_bad", "nobody")).toThrow();
    expect(() => insert(db, "prc_bad2", "dot", "zombie")).toThrow();
    expect(runMigrations(db, { dir: migrationsUpTo(9) })).toEqual([]);
  });

  it("空库跑完全部迁移，processes 的表结构和跑完 008 再跑后面的一样", () => {
    const fresh = openDatabase(":memory:");
    const upgraded = openDatabase(":memory:", { migrate: false });
    dbs.push(fresh, upgraded);
    runMigrations(upgraded, { dir: migrationsUpTo(8) });
    runMigrations(upgraded);
    const sql = (db: Db) => db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'processes'")?.sql;
    expect(sql(upgraded)).toBe(sql(fresh));
    expect(sql(fresh)).toContain("'dot'");
  });
});
