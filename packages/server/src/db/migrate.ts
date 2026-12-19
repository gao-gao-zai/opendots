// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移（m1-spec 5.7）：按编号命名的 SQL 文件，启动时按顺序执行，记录在 schema_migrations 表里。
// 已发布的迁移不改，只追加新的。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { layout } from "../runtime/layout.ts";
import type { Db } from "./database.ts";

/**
 * 迁移目录（m6-spec 4.1）：问 layout，开发时是 db/migrations，打包后是 app/migrations。
 * 打包后原来按 import.meta.url 拼的 ./migrations/ 碰巧也对（server.mjs 就在 app 里，m6-checks F2 第 2 条），改成问 layout 是为了不靠巧合。
 * 用的时候才算（不在模块顶层），打包版缺文件时是启动时的普通错误。
 */
export function defaultMigrationsDir(): string {
  return layout().migrationsDir;
}

const FILE_RE = /^(\d{3,})_[A-Za-z0-9_.-]*\.sql$/;

export interface MigrationFile {
  version: number;
  name: string;
  path: string;
}

export function listMigrations(dir: string = defaultMigrationsDir()): MigrationFile[] {
  const out: MigrationFile[] = [];
  for (const name of readdirSync(dir)) {
    const m = FILE_RE.exec(name);
    if (!m) continue;
    out.push({ version: Number(m[1]), name, path: join(dir, name) });
  }
  out.sort((a, b) => a.version - b.version);
  for (let i = 1; i < out.length; i++) {
    if (out[i]!.version === out[i - 1]!.version) throw new Error(`迁移编号重复：${out[i - 1]!.name} 和 ${out[i]!.name}`);
  }
  return out;
}

export interface MigrateOptions {
  dir?: string;
  now?: () => string;
}

/** 执行还没执行过的迁移，每个迁移一个事务。返回这次执行的文件名。 */
export function runMigrations(db: Db, opts: MigrateOptions = {}): string[] {
  const now = opts.now ?? (() => new Date().toISOString());
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT",
  );
  const files = listMigrations(opts.dir);
  const applied = new Map(db.all<{ version: number; name: string }>("SELECT version, name FROM schema_migrations").map((r) => [Number(r.version), r.name]));
  const known = new Map(files.map((f) => [f.version, f.name]));
  for (const [version, name] of applied) {
    const expected = known.get(version);
    if (expected === undefined) throw new Error(`数据库里有程序不认识的迁移 ${version}：数据库比程序新`);
    if (name !== expected) throw new Error(`数据库迁移 ${version} 名称不一致：已执行 ${name}，当前程序需要 ${expected}`);
  }
  const done: string[] = [];
  for (const f of files) {
    if (applied.has(f.version)) continue;
    const sql = readFileSync(f.path, "utf8");
    db.tx(() => {
      db.exec(sql);
      db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", f.version, f.name, now());
    });
    done.push(f.name);
  }
  return done;
}
