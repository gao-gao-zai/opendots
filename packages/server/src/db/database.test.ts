// SPDX-License-Identifier: GPL-3.0-or-later
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fts5Available, openDatabase, sqliteVersion, type Db } from "./database.ts";
import { CommandConfig, DEFAULT_CHECK_RUN_ON } from "@opendots/contracts";
import { defaultMigrationsDir, listMigrations, runMigrations } from "./migrate.ts";

const dirs: string[] = [];
const dbs: Db[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "opendots-db-"));
  dirs.push(d);
  return d;
}
function open(file: string, opts?: Parameters<typeof openDatabase>[1]): Db {
  const db = openDatabase(file, opts);
  dbs.push(db);
  return db;
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("openDatabase", () => {
  it("设置 WAL、synchronous=FULL、外键和 busy_timeout", () => {
    const db = open(join(tmp(), "sub", "a.db"), { busyTimeoutMs: 1234 });
    expect(db.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode).toBe("wal");
    expect(db.get<{ synchronous: number }>("PRAGMA synchronous")?.synchronous).toBe(2);
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
    expect(db.get<{ timeout: number }>("PRAGMA busy_timeout")?.timeout).toBe(1234);
    expect(sqliteVersion(db)).toMatch(/^3\.\d+/);
  });

  it("FTS5 可用", () => {
    const db = open(":memory:");
    expect(fts5Available(db)).toBe(true);
    // 自检不留下东西
    expect(db.all("SELECT name FROM temp.sqlite_master")).toEqual([]);
  });

  it("所有表都是 STRICT（FTS5 的虚拟表和它自己建的影子表不算，m3-spec 8.7）", () => {
    const db = open(":memory:");
    const rows = db.all<{ name: string; strict: number }>(
      "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'",
    );
    expect(rows.map((r) => r.name)).toContain("memory_fts_rows");
    expect(rows.map((r) => r.name)).not.toContain("memory_fts_data");
    expect(rows.length).toBeGreaterThan(20);
    for (const r of rows) expect([r.name, r.strict]).toEqual([r.name, 1]);
  });
});

describe("迁移", () => {
  it("只执行一次，记录在 schema_migrations", () => {
    const file = join(tmp(), "m.db");
    const db = open(file);
    expect(db.all<{ version: number; name: string }>("SELECT version, name FROM schema_migrations ORDER BY version")).toEqual(
      listMigrations().map((m) => ({ version: m.version, name: m.name })),
    );
    expect(listMigrations()[0]!.name).toBe("001_init.sql");
    db.close();
    const again = open(file);
    expect(runMigrations(again)).toEqual([]);
  });

  it("按编号顺序执行新加的迁移", () => {
    const dir = tmp();
    writeFileSync(join(dir, "002_b.sql"), "CREATE TABLE b (x TEXT NOT NULL) STRICT; INSERT INTO a VALUES ('from-2');");
    writeFileSync(join(dir, "001_a.sql"), "CREATE TABLE a (x TEXT NOT NULL) STRICT;");
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const db = open(":memory:", { migrate: false });
    expect(runMigrations(db, { dir, now: () => "T" })).toEqual(["001_a.sql", "002_b.sql"]);
    expect(db.all("SELECT x FROM a")).toEqual([{ x: "from-2" }]);
    writeFileSync(join(dir, "010_c.sql"), "INSERT INTO a VALUES ('from-10');");
    expect(runMigrations(db, { dir })).toEqual(["010_c.sql"]);
  });

  it("失败的迁移整体回滚", () => {
    const dir = tmp();
    writeFileSync(join(dir, "001_bad.sql"), "CREATE TABLE ok (x TEXT) STRICT; INSERT INTO nope VALUES (1);");
    const db = open(":memory:", { migrate: false });
    expect(() => runMigrations(db, { dir })).toThrow();
    expect(db.all("SELECT name FROM sqlite_master WHERE name = 'ok'")).toEqual([]);
    expect(db.all("SELECT * FROM schema_migrations")).toEqual([]);
  });

  it("编号重复、数据库比程序新都报错", () => {
    const dir = tmp();
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "001_a.sql"), "SELECT 1;");
    writeFileSync(join(dir, "001_b.sql"), "SELECT 1;");
    expect(() => listMigrations(dir)).toThrow(/重复/);
    const dir2 = tmp();
    writeFileSync(join(dir2, "001_a.sql"), "SELECT 1;");
    const db = open(":memory:", { migrate: false });
    runMigrations(db, { dir: dir2 });
    db.run("INSERT INTO schema_migrations VALUES (7, '007_future.sql', 'T')");
    expect(() => runMigrations(db, { dir: dir2 })).toThrow(/比程序新/);
  });

  it("已执行的迁移文件名与程序记录不同，在执行后续迁移前报错", () => {
    const dir = tmp();
    writeFileSync(join(dir, "016_builtin_runtime.sql"), "SELECT 1;");
    writeFileSync(join(dir, "017_next.sql"), "SELECT 1;");
    const db = open(":memory:", { migrate: false });
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
    db.run("INSERT INTO schema_migrations VALUES (16, '016_antigravity_runtime.sql', 'T')");
    expect(() => runMigrations(db, { dir })).toThrow(/016_antigravity_runtime\.sql.*016_builtin_runtime\.sql/);
    expect(db.all("SELECT version FROM schema_migrations")).toEqual([{ version: 16 }]);
  });
});

describe("002_command_config_run_on（6.4）", () => {
  it("给已有的命令快照补上运行时机：检查命令用默认值，初始化命令为 null，已经有的不动", () => {
    // 先只跑 001，造出老数据库里的命令快照，再跑全部迁移。
    const dir = tmp();
    copyFileSync(join(defaultMigrationsDir(), "001_init.sql"), join(dir, "001_init.sql"));
    const db = open(":memory:", { migrate: false });
    runMigrations(db, { dir });
    const legacy = (id: string, kind: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ id, projectId: "prj_1", kind, name: id, commandLine: "true", timeoutSec: 600, status: "approved", requestId: null, supersededBy: null, createdAt: "T", updatedAt: "T", ...extra });
    const insert = (id: string, kind: string, payload: string) =>
      db.run("INSERT INTO command_configs (command_config_id, project_id, kind, status, payload_json) VALUES (?, 'prj_1', ?, 'approved', ?)", id, kind, payload);
    insert("chk_old", "check", legacy("chk_old", "check"));
    insert("ini_old", "init", legacy("ini_old", "init"));
    const custom = { afterReport: false, readOnlyAgents: false, beforeMerge: true };
    insert("chk_new", "check", legacy("chk_new", "check", { runOn: custom }));

    expect(runMigrations(db)).toEqual(listMigrations().slice(1).map((m) => m.name));
    const runOn = (id: string) =>
      JSON.parse(db.get<{ p: string }>("SELECT payload_json AS p FROM command_configs WHERE command_config_id = ?", id)!.p).runOn;
    expect(runOn("chk_old")).toEqual({ afterReport: true, readOnlyAgents: false, beforeMerge: true });
    expect(runOn("ini_old")).toBeNull();
    expect(runOn("chk_new")).toEqual(custom);
    // 补完的快照能按 contracts 解析。
    const row = db.get<{ p: string }>("SELECT payload_json AS p FROM command_configs WHERE command_config_id = 'chk_old'")!;
    expect(CommandConfig.parse(JSON.parse(row.p)).runOn).toEqual(DEFAULT_CHECK_RUN_ON);
  });
});

describe("Db", () => {
  it("缓存预编译语句", () => {
    const db = open(":memory:", { migrate: false });
    expect(db.prepare("SELECT 1")).toBe(db.prepare("SELECT 1"));
  });

  it("tx：提交、回滚、嵌套用 SAVEPOINT", () => {
    const db = open(":memory:", { migrate: false });
    db.exec("CREATE TABLE t (x INTEGER NOT NULL) STRICT");
    db.tx(() => db.run("INSERT INTO t VALUES (1)"));
    expect(() =>
      db.tx(() => {
        db.run("INSERT INTO t VALUES (2)");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    db.tx(() => {
      db.run("INSERT INTO t VALUES (3)");
      expect(db.inTransaction).toBe(true);
      expect(() =>
        db.tx(() => {
          db.run("INSERT INTO t VALUES (4)");
          throw new Error("inner");
        }),
      ).toThrow("inner");
      db.tx(() => db.run("INSERT INTO t VALUES (5)"));
    });
    expect(db.inTransaction).toBe(false);
    expect(db.all<{ x: number }>("SELECT x FROM t ORDER BY x").map((r) => r.x)).toEqual([1, 3, 5]);
  });

  it("CHECK 约束生效", () => {
    const db = open(":memory:");
    expect(() =>
      db.run("INSERT INTO dots (dot_id, status, updated_at, payload_json) VALUES ('d', 'sleeping', 'T', '{}')"),
    ).toThrow(/CHECK/);
  });
});
