// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移（m1-spec 5.7）：按编号命名的 SQL 文件，启动时按顺序执行，记录在 schema_migrations 表里。
// 已发布的迁移不改，只追加新的。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "./database.ts";

export const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

const FILE_RE = /^(\d{3,})_[A-Za-z0-9_.-]*\.sql$/;

export interface MigrationFile {
  version: number;
  name: string;
  path: string;
}

export function listMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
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
  const applied = new Set(db.all<{ version: number }>("SELECT version FROM schema_migrations").map((r) => Number(r.version)));
  const known = new Set(files.map((f) => f.version));
  for (const v of applied) {
    if (!known.has(v)) throw new Error(`数据库里有程序不认识的迁移 ${v}：数据库比程序新`);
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
