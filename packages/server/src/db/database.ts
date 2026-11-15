// SPDX-License-Identifier: GPL-3.0-or-later
// 打开 SQLite（m1-spec 5.7、D-112、D-169）：node:sqlite 的同步接口，外面包一层预编译语句缓存和事务帮手。
// 注意 node:sqlite 编译时 DQS=0：SQL 里的字符串常量必须用单引号。
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { runMigrations } from "./migrate.ts";

export type SqlValue = SQLInputValue;
export type Row = Record<string, unknown>;

/** 语句缓存上限：Where 拼出来的 SQL 形状有限，但仍然设个上限，按最早放入的淘汰。 */
const STATEMENT_CACHE_LIMIT = 512;

export class Db {
  readonly raw: DatabaseSync;
  readonly file: string;
  private readonly cache = new Map<string, StatementSync>();
  private savepointDepth = 0;

  constructor(raw: DatabaseSync, file: string) {
    this.raw = raw;
    this.file = file;
  }

  /** 预编译并缓存。 */
  prepare(sql: string): StatementSync {
    let st = this.cache.get(sql);
    if (st) return st;
    st = this.raw.prepare(sql);
    if (this.cache.size >= STATEMENT_CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(sql, st);
    return st;
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  get<T = Row>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: SqlValue[]): T[] {
    return this.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SqlValue[]): { changes: number; lastInsertRowid: number } {
    const r = this.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get inTransaction(): boolean {
    return this.raw.isTransaction;
  }

  /**
   * 写事务：最外层用 BEGIN IMMEDIATE（5.1），嵌套的用 SAVEPOINT。
   * fn 正常返回就提交，抛错就回滚并把错误继续抛出。fn 必须是同步的。
   */
  tx<T>(fn: () => T): T {
    if (!this.raw.isTransaction) {
      this.raw.exec("BEGIN IMMEDIATE");
      let out: T;
      try {
        out = fn();
      } catch (err) {
        if (this.raw.isTransaction) this.raw.exec("ROLLBACK");
        throw err;
      }
      try {
        this.raw.exec("COMMIT");
      } catch (err) {
        if (this.raw.isTransaction) this.raw.exec("ROLLBACK");
        throw err;
      }
      return out;
    }
    const name = `sp_${++this.savepointDepth}`;
    this.raw.exec(`SAVEPOINT ${name}`);
    try {
      const out = fn();
      this.raw.exec(`RELEASE ${name}`);
      return out;
    } catch (err) {
      this.raw.exec(`ROLLBACK TO ${name}`);
      this.raw.exec(`RELEASE ${name}`);
      throw err;
    } finally {
      this.savepointDepth--;
    }
  }

  close(): void {
    this.cache.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}

export interface OpenDatabaseOptions {
  /** 等锁的毫秒数（busy_timeout）。默认 5000。 */
  busyTimeoutMs?: number;
  /** 打开后跑迁移。默认 true。 */
  migrate?: boolean;
  /** 迁移目录，默认 db/migrations。 */
  migrationsDir?: string;
}

/** 打开数据库，设置 WAL、synchronous=FULL（D-169）、外键和等锁时间，然后跑迁移。 */
export function openDatabase(file: string, opts: OpenDatabaseOptions = {}): Db {
  const busy = opts.busyTimeoutMs ?? 5000;
  if (file !== ":memory:" && !file.startsWith("file:")) mkdirSync(dirname(file), { recursive: true });
  const raw = new DatabaseSync(file, { timeout: busy, enableForeignKeyConstraints: true });
  const db = new Db(raw, file);
  try {
    db.get("PRAGMA journal_mode=WAL");
    db.exec(`PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${Math.max(0, Math.floor(busy))};`);
    if (opts.migrate !== false) runMigrations(db, opts.migrationsDir === undefined ? {} : { dir: opts.migrationsDir });
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** FTS5 自检（D-112）：在 temp 库里建一张虚拟表再删掉，不碰数据库文件。 */
export function fts5Available(db: Db): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE temp.__opendots_fts5_probe USING fts5(x); DROP TABLE temp.__opendots_fts5_probe;");
    return true;
  } catch {
    return false;
  }
}

export function sqliteVersion(db: Db): string {
  return String(db.get<{ v: string }>("SELECT sqlite_version() AS v")?.v ?? "");
}
