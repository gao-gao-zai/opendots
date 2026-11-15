// SPDX-License-Identifier: GPL-3.0-or-later
// 网页会话（m1-spec 7.4）：web_sessions 表只存 Cookie 的哈希。它不是投影，不经过命令和事件。
import type { Db } from "../db/database.ts";
import type { WebSession, WebSessionStore } from "../types.ts";

export class SqliteWebSessionStore implements WebSessionStore {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  put(s: WebSession): void {
    this.db.run(
      "INSERT INTO web_sessions (session_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (session_hash) DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at, last_seen_at = excluded.last_seen_at",
      s.sessionHash,
      s.createdAt,
      s.expiresAt,
      s.lastSeenAt,
    );
  }

  get(sessionHash: string): WebSession | null {
    const r = this.db.get<{ session_hash: string; created_at: string; expires_at: string; last_seen_at: string }>(
      "SELECT session_hash, created_at, expires_at, last_seen_at FROM web_sessions WHERE session_hash = ?",
      sessionHash,
    );
    return r ? { sessionHash: r.session_hash, createdAt: r.created_at, expiresAt: r.expires_at, lastSeenAt: r.last_seen_at } : null;
  }

  touch(sessionHash: string, at: string): void {
    this.db.run("UPDATE web_sessions SET last_seen_at = ? WHERE session_hash = ?", at, sessionHash);
  }

  delete(sessionHash: string): void {
    this.db.run("DELETE FROM web_sessions WHERE session_hash = ?", sessionHash);
  }

  /** 还有效的会话数（启动时决定要不要打印配对链接）。 */
  activeCount(now: string): number {
    return this.db.get<{ n: number }>("SELECT count(*) AS n FROM web_sessions WHERE expires_at > ?", now)?.n ?? 0;
  }

  /** 删掉已过期的会话，返回删掉的条数。 */
  deleteExpired(now: string): number {
    return this.db.run("DELETE FROM web_sessions WHERE expires_at <= ?", now).changes;
  }
}
