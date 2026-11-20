// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 011（m5-spec 13.4）：外部程序的令牌 api_tokens（读模型）和最后使用时间 api_token_usage（不是投影）。
// 哈希唯一、领取前可以为空（多个 pending 的令牌并存）；状态有 CHECK；再跑一遍什么都不做。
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
  const dir = mkdtempSync(join(tmpdir(), "opendots-m011-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= version)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

const insert = (db: Db, id: string, hash: string | null, status: string) =>
  db.run("INSERT INTO api_tokens (token_id, token_hash, status, payload_json) VALUES (?, ?, ?, '{}')", id, hash, status);

describe("011_api_tokens.sql", () => {
  it("跑完 010 的库跑 011：两张新表；领取前哈希为空可以有多个，领取后哈希唯一；状态有 CHECK", () => {
    const db = openDatabase(":memory:", { migrate: false });
    dbs.push(db);
    runMigrations(db, { dir: migrationsUpTo(10) });
    expect(runMigrations(db, { dir: migrationsUpTo(11) })).toEqual(["011_api_tokens.sql"]);
    insert(db, "tok_a", null, "pending");
    insert(db, "tok_b", null, "pending");
    insert(db, "tok_c", "a".repeat(64), "active");
    expect(() => insert(db, "tok_d", "a".repeat(64), "active")).toThrow();
    expect(() => insert(db, "tok_e", null, "expired")).toThrow();
    db.run("INSERT INTO api_token_usage (token_id, last_used_at) VALUES ('tok_c', 'T')");
    expect(() => db.run("INSERT INTO api_token_usage (token_id, last_used_at) VALUES ('tok_c', 'T2')")).toThrow();
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM api_tokens")?.n).toBe(3);
    expect(runMigrations(db, { dir: migrationsUpTo(11) })).toEqual([]);
  });

  it("按哈希查令牌走唯一索引", () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    const plan = db
      .all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT payload_json FROM api_tokens WHERE token_hash = ?", "x")
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toMatch(/USING INDEX sqlite_autoindex_api_tokens/);
  });
});
