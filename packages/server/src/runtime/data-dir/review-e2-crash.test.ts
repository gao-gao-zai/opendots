// SPDX-License-Identifier: GPL-3.0-or-later
// Adversarial review of block E2 (copy / verify / switch / crash points).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { appendEvent } from "../../store/event-log.ts";
import { ensurePaths, resolvePaths } from "../basics.ts";
import { acquireInstanceLock, type InstanceLock } from "../instance-lock.ts";
import { DataDirStartupError, readRelocating, writeRelocating } from "./location.ts";
import { readRecord, writeRecord, type RelocationRecord } from "./records.ts";
import { relocate, SimulatedCrash, type RelocateDeps, type RestartRequestLike } from "./relocate.ts";
import { resolveStartupDataDir } from "./startup.ts";
import { recoverUnfinishedMoves } from "./switch.ts";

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

describe("review-e2: permissions of the new data dir root", () => {
  it("target pre-created as an empty 0755 dir: the new data dir root must get the source's 0700, not stay world-readable", async () => {
    const f = fixture();
    mkdirSync(f.to, { mode: 0o755 });
    chmodSync(f.to, 0o755);
    const r = await relocate(deps(f));
    expect(r.ok).toBe(true);
    const dbMode = (statSync(join(f.to, "opendots.db")).mode & 0o777).toString(8);
    // the DB backup is created with the default umask, so the root dir is the only thing protecting it
    expect({ root: (statSync(f.to).mode & 0o777).toString(8), db: dbMode }).toEqual({ root: (statSync(f.from).mode & 0o777).toString(8), db: dbMode });
  });

  it("搬家失败：你事先建好的目录权限改回原来的", async () => {
    const f = fixture();
    mkdirSync(f.to, { mode: 0o755 });
    chmodSync(f.to, 0o755);
    const originalMode = statSync(f.to).mode & 0o777;
    const r = await relocate(deps(f, { hooks: { copy: { afterCopy: () => writeFileSync(join(f.to, "worktrees", "prj", "ws", "a.txt"), "hellO\n") } } }));
    expect(r.ok).toBe(false);
    expect(readdirSync(f.to)).toEqual([]);
    expect(statSync(f.to).mode & 0o777).toBe(originalMode);
  });

  it("ensurePaths：已经存在的数据目录在 POSIX 上也改成 0700", () => {
    const f = fixture();
    const dir = join(f.root, "existing");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const originalMode = statSync(dir).mode & 0o777;
    ensurePaths(resolvePaths(dir, join(f.root, "k", "master.key")), process.platform);
    expect(statSync(dir).mode & 0o777).toBe(process.platform === "win32" ? originalMode : 0o700);
  });
});

describe("review-e2: crash recovery", () => {
  it("copying record with masterKey placed (crash between step 5 and step 6): recovery must remove the key it placed, like failInPlace does", () => {
    const f = fixture();
    const keyFrom = join(f.root, "cfgkeys", "master.key");
    const keyTo = join(f.root, "cfgkeys", "keys", "abc", "master.key");
    mkdirSync(join(f.root, "cfgkeys", "keys", "abc"), { recursive: true });
    writeFileSync(keyFrom, Buffer.alloc(32, 1), { mode: 0o600 });
    writeFileSync(keyTo, Buffer.alloc(32, 1), { mode: 0o600 }); // placed by step 5
    // 审查原来的记录没有 createdTarget；真的搬家走到第 5 步时记录里已经有了（目录是我们建的），这里补上
    const rec: RelocationRecord = { version: 1, moveId: "mov_1", from: f.from, to: f.to, state: "copying", reason: null, createdAt: T, updatedAt: T, masterKey: { from: keyFrom, to: keyTo }, createdTarget: true };
    writeRecord(f.configDir, rec);
    mkdirSync(f.to);
    writeRelocating(f.to, { version: 1, moveId: "mov_1", from: f.from });
    writeFileSync(join(f.to, "opendots.db"), "x");
    gone(f);
    const r = resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now });
    expect(r.dataDir).toBe(f.from);
    expect(existsSync(f.to)).toBe(false);
    expect(readRecord(f.configDir, "mov_1")?.state).toBe("failed");
    expect(existsSync(keyTo)).toBe(false);
    expect(existsSync(join(f.root, "cfgkeys", "keys", "abc"))).toBe(false);
    expect(existsSync(keyFrom)).toBe(true);
    expect(readRecord(f.configDir, "mov_1")?.reason).toMatch(/主密钥也删掉了/);
  });

  it("新位置的主密钥和旧的不一样（可能属于别的数据目录）：回滚时不碰", () => {
    const f = fixture();
    const keyFrom = join(f.root, "cfgkeys", "master.key");
    const keyTo = join(f.root, "cfgkeys", "keys", "abc", "master.key");
    mkdirSync(join(f.root, "cfgkeys", "keys", "abc"), { recursive: true });
    writeFileSync(keyFrom, Buffer.alloc(32, 1), { mode: 0o600 });
    writeFileSync(keyTo, Buffer.alloc(32, 2), { mode: 0o600 });
    writeRecord(f.configDir, { version: 1, moveId: "mov_1", from: f.from, to: f.to, state: "copying", reason: null, createdAt: T, updatedAt: T, masterKey: { from: keyFrom, to: keyTo } });
    gone(f);
    resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now });
    expect(existsSync(keyTo)).toBe(true);
  });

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

describe("review-e2: target emptiness is not re-checked after quiesce", () => {
  it("a file lands in the (checked-empty) target while quiesce waits for agents: the move must not rm -rf it", async () => {
    const f = fixture();
    mkdirSync(f.to); // user pre-created an empty dir; check passed
    const userFile = join(f.to, "users-own-notes.txt");
    const r = await relocate(
      deps(f, {
        quiesce: async () => {
          // quiesce can take a while (stopping agents, waiting for the bus); meanwhile something writes into the target
          writeFileSync(userFile, "precious\n");
        },
      }),
    );
    expect({ ok: r.ok, userFileStillThere: existsSync(userFile) }).toEqual({ ok: false, userFileStillThere: true });
    // 静默以后再看一次：停下，什么都没动（没写 RELOCATING.json，也没复制）
    expect(readdirSync(f.to)).toEqual(["users-own-notes.txt"]);
    expect(readRecord(f.configDir, "mov_1")).toMatchObject({ state: "failed", reason: expect.stringMatching(/在检查之后有了东西.*users-own-notes\.txt/) });
  });

  it("目标在静默期间被建成了文件：停下，不动它", async () => {
    const f = fixture();
    const r = await relocate(deps(f, { quiesce: async () => writeFileSync(f.to, "not a dir") }));
    expect(r.ok).toBe(false);
    expect(readRecord(f.configDir, "mov_1")?.reason).toMatch(/变成了文件/);
  });
});

describe("review-e2: 失败、取消、恢复时只删复制写进去的东西（E2-R3、E2-HTTP-1）", () => {
  it("复制途中别的程序往目标里放了文件：核对不过；我们写的删掉，它的留着；目录是我们建的但不空，留着；RELOCATING.json 删了", async () => {
    const f = fixture();
    const foreign = join(f.to, "worktrees", "sync-client.tmp");
    const r = await relocate(deps(f, { hooks: { copy: { afterCopy: () => writeFileSync(foreign, "not ours") } } }));
    expect(r).toMatchObject({ ok: false, cancelled: false });
    expect(readdirSync(f.to, { recursive: true, encoding: "utf8" }).map((p) => p.replaceAll("\\", "/")).sort()).toEqual(["worktrees", "worktrees/sync-client.tmp"]);
    expect(readRecord(f.configDir, "mov_1")?.reason).toMatch(/多了 worktrees\/sync-client\.tmp.*留着没删/);
  });

  it("你事先建好的空目录，取消以后：复制进去的删掉，目录留着", async () => {
    const f = fixture();
    mkdirSync(f.to);
    const ac = new AbortController();
    const r = await relocate(deps(f, { signal: ac.signal, hooks: { copy: { afterCopy: () => ac.abort() } } }));
    expect(r).toMatchObject({ ok: false, cancelled: true });
    expect(readdirSync(f.to)).toEqual([]);
    expect(readRecord(f.configDir, "mov_1")?.createdTarget).toBe(false);
  });

  it("目标是我们建的：失败以后整个删掉", async () => {
    const f = fixture();
    const r = await relocate(deps(f, { hooks: { copy: { afterCopy: () => writeFileSync(join(f.to, "worktrees", "prj", "ws", "a.txt"), "hellO\n") } } }));
    expect(r.ok).toBe(false);
    expect(existsSync(f.to)).toBe(false);
    expect(readRecord(f.configDir, "mov_1")?.createdTarget).toBe(true);
  });

  async function crashedAfterCopy(f: Fixture, over: Partial<RelocateDeps> = {}): Promise<void> {
    await expect(relocate(deps(f, { ...over, hooks: { crash: (p) => { if (p === "after_copy") throw new SimulatedCrash(p); } } }))).rejects.toThrow(SimulatedCrash);
    gone(f);
  }

  it("复制时崩溃、目标里又多了别人的文件：下次启动只删复制进去的（按旧目录认），别人的留着，原因照实写", async () => {
    const f = fixture();
    await crashedAfterCopy(f);
    writeFileSync(join(f.to, "memory", "not-ours.md"), "x");
    const r = resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now });
    expect(r.dataDir).toBe(f.from);
    expect(readdirSync(f.to, { recursive: true, encoding: "utf8" }).map((p) => p.replaceAll("\\", "/")).sort()).toEqual(["memory", "memory/not-ours.md"]);
    expect(readRecord(f.configDir, "mov_1")).toMatchObject({ state: "failed", reason: expect.stringMatching(/memory\/not-ours\.md.*留着没删/) });
  });

  it("复制时崩溃、目标是你事先建好的空目录：下次启动删掉复制进去的，目录留着", async () => {
    const f = fixture();
    mkdirSync(f.to);
    await crashedAfterCopy(f);
    resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now });
    expect(readdirSync(f.to)).toEqual([]);
    expect(readRecord(f.configDir, "mov_1")?.reason).toMatch(/目录是你事先建的，留着/);
  });
});

describe("review-e2: 回滚删到一半又崩溃（E2-R7）", () => {
  // 审查原来的用例手工造了"RELOCATING.json 先被删掉、别的还在"的状态，断言下次启动把它删掉。
  // 改了删除的顺序以后（RELOCATING.json 最后删）回滚本身不会留下这种状态；没有标记、里面又有东西的目录认不出是谁的，
  // 按 E2-R3 的要求不能 rm -rf。所以改成：在回滚途中注入崩溃，确认 RELOCATING.json 还在、下次启动接着删完；
  // 没有标记的目录不删，原因照实写（不说"已经删掉"）。
  it("每删一样之前都可能崩溃：RELOCATING.json 一直在到最后，下次启动接着删完，原因是已经删掉", async () => {
    const f = fixture();
    await expect(relocate(deps(f, { hooks: { crash: (p) => { if (p === "after_copy") throw new SimulatedCrash(p); } } }))).rejects.toThrow(SimulatedCrash);
    gone(f);
    // 第 n 次删之前崩溃，n 从 1 开始一直试到删完
    for (let n = 1; ; n++) {
      let k = 0;
      let crashed = false;
      try {
        recoverUnfinishedMoves({ configDir: f.configDir, now, hooks: { beforeRemove: () => { if (++k === n) throw new SimulatedCrash(`第 ${n} 次删之前`); } } });
      } catch (e) {
        if (!(e instanceof SimulatedCrash)) throw e;
        crashed = true;
      }
      if (!crashed) break;
      expect(readRecord(f.configDir, "mov_1")?.state).toBe("copying");
      // 只剩一个空目录（RELOCATING.json 已经删了）或者 RELOCATING.json 还在
      if (existsSync(f.to)) expect(readRelocating(f.to)?.moveId === "mov_1" || readdirSync(f.to).length === 0).toBe(true);
      expect(n).toBeLessThan(100);
    }
    expect(existsSync(f.to)).toBe(false);
    expect(readRecord(f.configDir, "mov_1")).toMatchObject({ state: "failed", reason: expect.stringMatching(/新目录已经删掉/) });
  });

  it("没有 RELOCATING.json、里面有东西的目标：认不出是谁的，不删，原因不说已经删掉", () => {
    const f = fixture();
    const rec: RelocationRecord = { version: 1, moveId: "mov_1", from: f.from, to: f.to, state: "copying", reason: null, createdAt: T, updatedAt: T, masterKey: null, createdTarget: true };
    writeRecord(f.configDir, rec);
    mkdirSync(join(f.to, "worktrees", "prj", "ws"), { recursive: true });
    writeFileSync(join(f.to, "worktrees", "prj", "ws", "a.txt"), "hello\n");
    writeRelocating(f.to, { version: 1, moveId: "mov_1", from: f.from });
    unlinkSync(join(f.to, "RELOCATING.json"));
    gone(f);
    const r = resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now });
    expect(r.dataDir).toBe(f.from);
    expect(readRecord(f.configDir, "mov_1")?.state).toBe("failed");
    expect(readRecord(f.configDir, "mov_1")?.reason).not.toMatch(/已经删掉/);
    expect(readRecord(f.configDir, "mov_1")?.reason).toMatch(/没有这次搬家的 RELOCATING\.json.*没有删/);
    expect(existsSync(join(f.to, "worktrees", "prj", "ws", "a.txt"))).toBe(true);
  });
});
