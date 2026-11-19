// SPDX-License-Identifier: GPL-3.0-or-later
// Adversarial review of block E2 (copy / verify / switch / crash points).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { appendEvent } from "../../store/event-log.ts";
import { acquireInstanceLock, type InstanceLock } from "../instance-lock.ts";
import { DataDirStartupError } from "./location.ts";
import { readRecord, writeRecord, type RelocationRecord } from "./records.ts";
import { relocate, type RelocateDeps, type RestartRequestLike } from "./relocate.ts";
import { resolveStartupDataDir } from "./startup.ts";

const roots: string[] = [];
const dbs: Db[] = [];
const locks: InstanceLock[] = [];
afterEach(() => {
  for (const l of locks.splice(0)) {
    try {
      l.release();
    } catch {
      // already released
    }
  }
  for (const d of dbs.splice(0)) {
    try {
      d.close();
    } catch {
      // already closed
    }
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const T = "2026-11-19T00:00:00.000Z";
let tick = 0;
const now = () => new Date(Date.parse(T) + ++tick * 1000).toISOString();

interface Fixture {
  root: string;
  from: string;
  to: string;
  configDir: string;
  db: Db;
  lock: InstanceLock;
  restarts: RestartRequestLike[];
}

function fixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-review-e2-")));
  roots.push(root);
  const from = join(root, "home", ".opendots");
  const to = join(root, "new");
  const configDir = join(root, "config");
  mkdirSync(from, { recursive: true, mode: 0o700 });
  chmodSync(from, 0o700);
  const lock = acquireInstanceLock(from);
  locks.push(lock);
  const db = openDatabase(join(from, "opendots.db"));
  dbs.push(db);
  for (let i = 1; i <= 3; i++) appendEvent(db, { eventId: `evt_${i}`, body: { type: "settings.updated", payload: {} } as never, commandId: `cmd_${i}`, occurredAt: T });
  mkdirSync(join(from, "worktrees", "prj", "ws"), { recursive: true });
  writeFileSync(join(from, "worktrees", "prj", "ws", "a.txt"), "hello\n");
  mkdirSync(join(from, "memory"), { mode: 0o700 });
  writeFileSync(join(from, "memory", "m.md"), "secret memory\n");
  return { root, from, to, configDir, db, lock, restarts: [] };
}

function deps(f: Fixture, over: Partial<RelocateDeps> = {}): RelocateDeps {
  return {
    moveId: "mov_1",
    from: f.from,
    to: f.to,
    configDir: f.configDir,
    now,
    db: f.db.raw,
    quiesce: async () => {},
    worktrees: () => [],
    masterKey: null,
    newMasterKeyFile: join(f.root, "keys", "master.key"),
    requestRestart: (r) => f.restarts.push(r),
    totalBytes: 100,
    signal: new AbortController().signal,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ...over,
  };
}

/** 进程没了：库连接、实例锁都放掉。 */
function gone(f: Fixture): void {
  f.db.close();
  f.lock.release();
}

describe("review-e2: crash recovery", () => {
  // 审查原来断言第二次启动"返回旧目录"；按修法（旧目录的实例锁被占着就一律不动、拒绝启动）改成断言拒绝启动、说明原因
  it("another OpenDots launched while a move is copying (old instance alive, holding the old dir's lock): startup recovery must not destroy the live move", async () => {
    const f = fixture();
    let second: unknown = null;
    let during: { record: string | undefined; targetExists: boolean } | null = null;
    const r = await relocate(
      deps(f, {
        hooks: {
          copy: {
            afterCopy: () => {
              // a second `opendots` process starts now: main.ts runs resolveStartupDataDir before taking any lock
              try {
                second = resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now }).dataDir;
              } catch (e) {
                second = e;
              }
              during = { record: readRecord(f.configDir, "mov_1")?.state, targetExists: existsSync(f.to) };
            },
          },
        },
      }),
    );
    expect(second).toBeInstanceOf(DataDirStartupError);
    expect((second as Error).message).toMatch(/另一个 OpenDots 正在搬数据目录.*什么都没有改/);
    expect(during).toEqual({ record: "copying", targetExists: true });
    expect({ ok: r.ok, reason: (r as { reason?: string }).reason?.slice(0, 160), targetExists: existsSync(f.to), record: readRecord(f.configDir, "mov_1")?.state }).toEqual({ ok: true, reason: undefined, targetExists: true, record: "switched" });
  });

  it("verified record while the old dir is still locked: also untouched, refuse to start", () => {
    const f = fixture();
    const rec: RelocationRecord = { version: 1, moveId: "mov_1", from: f.from, to: f.to, state: "verified", reason: null, createdAt: T, updatedAt: T, masterKey: null };
    writeRecord(f.configDir, rec);
    mkdirSync(f.to);
    expect(() => resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now })).toThrow(/另一个 OpenDots 正在搬数据目录/);
    expect(readRecord(f.configDir, "mov_1")?.state).toBe("verified");
    expect(existsSync(join(f.from, "MOVED-TO.json"))).toBe(false);
    // 那边的进程没了以后照常补完
    gone(f);
    expect(resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now }).dataDir).toBe(f.to);
    expect(readRecord(f.configDir, "mov_1")?.state).toBe("switched");
  });
});
