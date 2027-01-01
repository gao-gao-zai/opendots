// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 012（m5-spec 13.4）：platform_state（vault、data_dir 两行，由 vault.updated、data_dir.updated 投影）。
// 跑完 011 的库跑 012：新表，按 key 唯一；再跑一遍什么都不做。迁移本身不写任何行（老数据目录第一次启动时补记）。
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
  const dir = mkdtempSync(join(tmpdir(), "opendots-m012-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= version)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

describe("012_platform_state.sql", () => {
  it("跑完 011 的库跑 012：新表是空的，key 唯一；再跑一遍什么都不做", () => {
    const db = openDatabase(":memory:", { migrate: false });
    dbs.push(db);
    runMigrations(db, { dir: migrationsUpTo(11) });
    expect(runMigrations(db, { dir: migrationsUpTo(12) })).toEqual(["012_platform_state.sql"]);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM platform_state")?.n).toBe(0);
    db.run("INSERT INTO platform_state (key, value_json, updated_at) VALUES ('vault', '{}', 'T')");
    expect(() => db.run("INSERT INTO platform_state (key, value_json, updated_at) VALUES ('vault', '{}', 'T2')")).toThrow();
    // value_json 不能为空
    expect(() => db.run("INSERT INTO platform_state (key, value_json, updated_at) VALUES ('data_dir', NULL, 'T')")).toThrow();
    expect(runMigrations(db, { dir: migrationsUpTo(12) })).toEqual([]);
  });

  it("空库跑完全部迁移，含后续执行目标索引", () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    expect(db.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").map((r) => Number(r.version))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
    ]);
  });
});
