// SPDX-License-Identifier: GPL-3.0-or-later
// 复制和核对、主密钥放置、搬家记录和两个标记、第 7 步每两小步之间和第 8 步注入崩溃（m5-spec 10.3、10.4、10.6、12.2）。
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { appendEvent } from "../../store/event-log.ts";
import { acquireInstanceLock, type InstanceLock } from "../instance-lock.ts";
import { copyDataDir, relinkTarget, verifyCopy, VerifyFailed } from "./copy.ts";
import { KeyPlacementConflict, placeKeyCopy } from "./keys.ts";
import { assertStartable, readMovedTo, readPointer, readRelocating, writeRelocating } from "./location.ts";
import { listRecords, readRecord, writeRecord, type RelocationRecord } from "./records.ts";
import { relocate, SimulatedCrash, type CrashPoint, type RelocateDeps, type RestartRequestLike } from "./relocate.ts";
import { resolveStartupDataDir } from "./startup.ts";

const roots: string[] = [];
const dbs: Db[] = [];
const locks: InstanceLock[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const l of locks.splice(0)) l.release();
  for (const d of dbs.splice(0)) d.close();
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

/** 一个像样的数据目录：真的库（有几条事件）、实例锁、worktrees、outputs、符号链接、logs/。 */
function fixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-reloc-")));
  roots.push(root);
  // 旧目录就是默认位置（~/.opendots）：没有指针时启动落在它上面
  const from = join(root, "home", ".opendots");
  const to = join(root, "new");
  const configDir = join(root, "config");
  mkdirSync(from, { recursive: true });
  const lock = acquireInstanceLock(from);
  locks.push(lock);
  const db = openDatabase(join(from, "opendots.db"));
  dbs.push(db);
  for (let i = 1; i <= 3; i++) appendEvent(db, { eventId: `evt_${i}`, body: { type: "settings.updated", payload: {} } as never, commandId: `cmd_${i}`, occurredAt: T });
  mkdirSync(join(from, "worktrees", "prj", "ws"), { recursive: true });
  writeFileSync(join(from, "worktrees", "prj", "ws", "a.txt"), "hello\n");
  mkdirSync(join(from, "outputs"), { mode: 0o750 });
  chmodSync(join(from, "outputs"), 0o750);
  writeFileSync(join(from, "outputs", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(join(from, "outputs", "run.sh"), 0o755);
  utimesSync(join(from, "outputs", "run.sh"), new Date("2020-01-02T03:04:05Z"), new Date("2020-01-02T03:04:05Z"));
  mkdirSync(join(from, "acp", "x", "1.0", "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(from, "acp", "x", "1.0", "real.js"), "x");
  symlinkSync("../real.js", join(from, "acp", "x", "1.0", "node_modules", ".bin", "rel"));
  symlinkSync(join(from, "acp", "x", "1.0", "real.js"), join(from, "acp", "x", "1.0", "node_modules", ".bin", "abs-in"));
  symlinkSync("/usr/bin/env", join(from, "acp", "x", "1.0", "node_modules", ".bin", "abs-out"));
  mkdirSync(join(from, "logs"));
  writeFileSync(join(from, "logs", "opendots.log"), "line 1\n");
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
    worktrees: () => [join(f.from, "worktrees", "prj", "ws")],
    masterKey: null,
    newMasterKeyFile: join(f.root, "keys", "master.key"),
    requestRestart: (r) => f.restarts.push(r),
    totalBytes: 100,
    signal: new AbortController().signal,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ...over,
  };
}

describe("复制（10.4）", () => {
  it("符号链接：相对的原样、绝对指向旧目录里面的换成新目录、指向外面的原样；权限位、修改时间保留；跳过实例锁、库文件、logs/", async () => {
    const f = fixture();
    mkdirSync(f.to);
    const opened: string[] = [];
    const r = await copyDataDir({ from: f.from, to: f.to, db: f.db.raw, backup: (db, dest) => sqliteBackup(db, dest), hooks: { onOpen: (p) => opened.push(p) } });
    const bin = join(f.to, "acp", "x", "1.0", "node_modules", ".bin");
    expect(readlinkSync(join(bin, "rel"))).toBe(readlinkSync(join(f.from, "acp", "x", "1.0", "node_modules", ".bin", "rel")));
    expect(readlinkSync(join(bin, "abs-in"))).toBe(join(f.to, "acp", "x", "1.0", "real.js"));
    expect(readlinkSync(join(bin, "abs-out"))).toBe(readlinkSync(join(f.from, "acp", "x", "1.0", "node_modules", ".bin", "abs-out")));
    if (process.platform !== "win32") expect(statSync(join(f.to, "outputs", "run.sh")).mode & 0o777).toBe(0o755);
    if (process.platform !== "win32") expect(statSync(join(f.to, "outputs")).mode & 0o777).toBe(0o750);
    expect(statSync(join(f.to, "outputs", "run.sh")).mtimeMs).toBe(statSync(join(f.from, "outputs", "run.sh")).mtimeMs);
    for (const skip of ["instance.lock", "instance.json", "logs", "opendots.db-wal", "opendots.db-shm"]) expect(existsSync(join(f.to, skip)), skip).toBe(false);
    expect(existsSync(join(f.to, "opendots.db"))).toBe(true);
    expect(r.db).toEqual({ maxSequence: 3, count: 3 });
    // 实例锁和数据库文件从没被 fs 打开
    expect(opened.some((p) => /instance\.(lock|json)$|opendots\.db/.test(p))).toBe(false);
    expect(opened.length).toBeGreaterThan(0);
    await verifyCopy({ from: f.from, to: f.to, result: r, hooks: { onOpen: (p) => opened.push(p) } });
    expect(opened.some((p) => /instance\.(lock|json)$|opendots\.db/.test(p))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("套接字跳过，列在结果里", async () => {
    const f = fixture();
    const sock = join(f.from, "outputs", "s.sock");
    const srv = createServer();
    servers.push(srv);
    await new Promise<void>((r, reject) => { srv.once("error", reject); srv.listen(sock, () => r()); });
    mkdirSync(f.to);
    const r = await copyDataDir({ from: f.from, to: f.to, db: f.db.raw, backup: (db, dest) => sqliteBackup(db, dest) });
    expect(r.skipped).toEqual([{ rel: "outputs/s.sock", reason: "套接字" }]);
    expect(existsSync(join(f.to, "outputs", "s.sock"))).toBe(false);
    await verifyCopy({ from: f.from, to: f.to, result: r });
  });

  it("relinkTarget：前缀按整段比；Windows 不分大小写", () => {
    expect(relinkTarget("/a/b/c", "/a/b", "/x", "linux")).toBe("/x/c");
    expect(relinkTarget("/a/bc/c", "/a/b", "/x", "linux")).toBe("/a/bc/c");
    expect(relinkTarget("C:\\Users\\U\\.OpenDots\\acp\\x", "c:\\users\\u\\.opendots", "D:\\od", "win32")).toBe("D:\\od\\acp\\x");
  });
});

describe("核对（10.4）", () => {
  async function copied(f: Fixture) {
    mkdirSync(f.to);
    return copyDataDir({ from: f.from, to: f.to, db: f.db.raw, backup: (db, dest) => sqliteBackup(db, dest) });
  }

  it("改了一个字节：sha256 对不上", async () => {
    const f = fixture();
    const r = await copied(f);
    writeFileSync(join(f.to, "worktrees", "prj", "ws", "a.txt"), "hellO\n");
    await expect(verifyCopy({ from: f.from, to: f.to, result: r })).rejects.toThrow(/a\.txt 的内容和源不一样/);
  });

  it("少一个文件", async () => {
    const f = fixture();
    const r = await copied(f);
    rmSync(join(f.to, "outputs", "run.sh"));
    await expect(verifyCopy({ from: f.from, to: f.to, result: r })).rejects.toThrow(/少了 outputs\/run\.sh/);
  });

  it("事件条数不对", async () => {
    const f = fixture();
    mkdirSync(f.to);
    const r = await copyDataDir({
      from: f.from,
      to: f.to,
      db: f.db.raw,
      backup: async (db, dest) => {
        await sqliteBackup(db, dest);
        const t = new DatabaseSync(dest);
        t.exec("DELETE FROM events WHERE sequence = 3");
        t.close();
      },
    });
    await expect(verifyCopy({ from: f.from, to: f.to, result: r })).rejects.toThrow(/事件对不上/);
  });

  it("复制之后源又变了：不切换，报出变了的路径", async () => {
    const f = fixture();
    const r = await copied(f);
    appendFileSync(join(f.from, "outputs", "run.sh"), "echo\n");
    writeFileSync(join(f.from, "outputs", "late.txt"), "x");
    const err = await verifyCopy({ from: f.from, to: f.to, result: r }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VerifyFailed);
    expect((err as VerifyFailed).problems.join("\n")).toMatch(/源里的 outputs\/run\.sh 又变了/);
    expect((err as VerifyFailed).problems.join("\n")).toMatch(/源里又多了 outputs\/late\.txt/);
  });

  it("worktree 在新位置 git status 失败：不通过", async () => {
    const f = fixture();
    const r = await copied(f);
    await expect(verifyCopy({ from: f.from, to: f.to, result: r, worktrees: [join(f.to, "worktrees", "prj", "ws")], gitStatus: async () => "fatal: detected dubious ownership" })).rejects.toThrow(
      /dubious ownership/,
    );
  });
});

describe("主密钥放置（10.3 第 5 步）", () => {
  it("放一份；已经有一样的算成功；不一样的停下、不碰它", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-key-")));
    roots.push(root);
    const src = join(root, "a", "master.key");
    mkdirSync(join(root, "a"));
    writeFileSync(src, Buffer.alloc(32, 7));
    const dst = join(root, "b", "keys", "x", "master.key");
    expect(placeKeyCopy(src, dst)).toBe("placed");
    expect(readFileSync(dst)).toEqual(Buffer.alloc(32, 7));
    if (process.platform !== "win32") expect(statSync(dst).mode & 0o777).toBe(0o600);
    expect(placeKeyCopy(src, dst)).toBe("same");
    writeFileSync(dst, Buffer.alloc(32, 9));
    expect(() => placeKeyCopy(src, dst)).toThrow(KeyPlacementConflict);
    expect(readFileSync(dst)).toEqual(Buffer.alloc(32, 9));
    expect(placeKeyCopy(join(root, "nope"), join(root, "c", "master.key"))).toBe("missing_source");
  });
});

describe("搬家（10.3）", () => {
  it("成功：新目录是一份核对过的拷贝；旧目录多一个 MOVED-TO.json；指针指向新目录；RELOCATING.json 删了；记录 switched；请求在新目录重启", async () => {
    const f = fixture();
    const r = await relocate(deps(f));
    expect(r.ok).toBe(true);
    expect(readMovedTo(f.from)).toMatchObject({ moveId: "mov_1", to: f.to });
    expect(readPointer(f.configDir)).toMatchObject({ dataDir: f.to, moveId: "mov_1" });
    expect(readRelocating(f.to)).toBeNull();
    expect(readRecord(f.configDir, "mov_1")?.state).toBe("switched");
    expect(f.restarts).toHaveLength(1);
    expect(f.restarts[0]).toMatchObject({ dataDir: f.to, carryUnlockedKey: true, masterKeyFile: join(f.root, "keys", "master.key") });
    // 旧目录别的都没动
    expect(readFileSync(join(f.from, "worktrees", "prj", "ws", "a.txt"), "utf8")).toBe("hello\n");
  });

  it("复制期间一直有日志写进 logs/：搬家照样成功；关掉旧服务以后 logs/ 复制到新目录", async () => {
    const f = fixture();
    let n = 0;
    const r = await relocate(
      deps(f, {
        onProgress: () => appendFileSync(join(f.from, "logs", "opendots.log"), `progress ${++n}\n`),
        hooks: { copy: { afterCopy: () => appendFileSync(join(f.from, "logs", "opendots.log"), "after copy\n") } },
      }),
    );
    expect(r.ok).toBe(true);
    expect(n).toBeGreaterThan(0);
    expect(existsSync(join(f.to, "logs"))).toBe(false);
    appendFileSync(join(f.from, "logs", "opendots.log"), "last line before stop\n");
    await f.restarts[0]!.afterStop!();
    expect(readFileSync(join(f.to, "logs", "opendots.log"), "utf8")).toContain("last line before stop");
  });

  it("核对失败（改一个字节）：删掉目标目录、记录 failed 写原因、在原地重启；旧目录没被改过", async () => {
    const f = fixture();
    const r = await relocate(deps(f, { hooks: { copy: { afterCopy: () => writeFileSync(join(f.to, "worktrees", "prj", "ws", "a.txt"), "hellO\n") } } }));
    expect(r).toMatchObject({ ok: false, cancelled: false });
    expect(existsSync(f.to)).toBe(false);
    expect(readRecord(f.configDir, "mov_1")).toMatchObject({ state: "failed" });
    expect(readRecord(f.configDir, "mov_1")?.reason).toMatch(/a\.txt/);
    expect(readMovedTo(f.from)).toBeNull();
    expect(readPointer(f.configDir)).toBeNull();
    expect(f.restarts).toEqual([expect.objectContaining({ carryUnlockedKey: true })]);
    expect(f.restarts[0]!.dataDir).toBeUndefined();
  });

  it("取消：同上，原因写明取消；主密钥放过去的也删掉", async () => {
    const f = fixture();
    const ac = new AbortController();
    mkdirSync(join(f.root, "keys-old"));
    writeFileSync(join(f.root, "keys-old", "master.key"), Buffer.alloc(32, 1));
    const r = await relocate(
      deps(f, {
        signal: ac.signal,
        masterKey: { from: join(f.root, "keys-old", "master.key"), to: join(f.root, "keys-new", "master.key") },
        hooks: { copy: { afterCopy: () => ac.abort() } },
      }),
    );
    expect(r).toMatchObject({ ok: false, cancelled: true });
    expect(existsSync(f.to)).toBe(false);
    expect(readRecord(f.configDir, "mov_1")?.reason).toContain("取消");
    expect(existsSync(join(f.root, "keys-new", "master.key"))).toBe(false);
  });

  it("主密钥：新位置已经有一把不一样的 → 停下报错、不碰它、按失败处理", async () => {
    const f = fixture();
    mkdirSync(join(f.root, "k1"));
    mkdirSync(join(f.root, "k2"));
    writeFileSync(join(f.root, "k1", "master.key"), Buffer.alloc(32, 1));
    writeFileSync(join(f.root, "k2", "master.key"), Buffer.alloc(32, 2));
    const r = await relocate(deps(f, { masterKey: { from: join(f.root, "k1", "master.key"), to: join(f.root, "k2", "master.key") } }));
    expect(r.ok).toBe(false);
    expect(readFileSync(join(f.root, "k2", "master.key"))).toEqual(Buffer.alloc(32, 2));
    expect(existsSync(f.to)).toBe(false);
  });
});

/** 只有一个能用的目录：startup 定下的那个能启动，另一个（还在的话）不能。 */
function landsOn(f: Fixture, env: Record<string, string> = {}): string {
  const r = resolveStartupDataDir({ env, home: join(f.root, "home"), configDir: f.configDir, now });
  const other = r.dataDir === f.from ? f.to : f.from;
  if (existsSync(other)) expect(() => assertStartable(other, "pointer")).toThrow();
  return r.dataDir;
}

describe("注入崩溃：下次启动按 10.6 的表落到唯一一个能用的目录", () => {
  const cases: [CrashPoint, "old" | "new", RelocationRecord["state"]][] = [
    ["after_record_copying", "old", "failed"],
    ["after_copy", "old", "failed"],
    ["after_verified", "new", "switched"],
    ["after_switch_1", "new", "switched"],
    ["after_switch_2", "new", "switched"],
    ["after_switch_3", "new", "switched"],
    // 第 8 步（重启）之前崩溃：记录已经是 switched，用指针指的新目录启动
    ["after_switched", "new", "switched"],
  ];
  for (const [point, where, state] of cases) {
    it(`${point} → ${where === "old" ? "旧目录" : "新目录"}`, async () => {
      const f = fixture();
      await expect(
        relocate(
          deps(f, {
            hooks: {
              crash: (p) => {
                if (p === point) throw new SimulatedCrash(p);
              },
            },
          }),
        ),
      ).rejects.toThrow(SimulatedCrash);
      expect(f.restarts).toHaveLength(0);
      // 崩溃：进程没了，实例锁、库连接都放掉
      f.db.close();
      f.lock.release();
      const landed = landsOn(f);
      expect(landed).toBe(where === "old" ? f.from : f.to);
      expect(readRecord(f.configDir, "mov_1")?.state).toBe(state);
      if (where === "old") expect(existsSync(f.to)).toBe(false);
      else {
        expect(readRelocating(f.to)).toBeNull();
        expect(readMovedTo(f.from)?.moveId).toBe("mov_1");
      }
      // 再启动一次结果一样（补做多少次都一样）
      expect(landsOn(f)).toBe(landed);
    });
  }

  it("设了 OPENDOTS_DATA_DIR 指着旧目录：补完切换后照样报错，提醒改环境变量", async () => {
    const f = fixture();
    await expect(relocate(deps(f, { hooks: { crash: (p) => { if (p === "after_switch_2") throw new SimulatedCrash(p); } } }))).rejects.toThrow(SimulatedCrash);
    f.db.close();
    f.lock.release();
    expect(() => resolveStartupDataDir({ env: { OPENDOTS_DATA_DIR: f.from }, home: f.root, configDir: f.configDir, now })).toThrow(/OPENDOTS_DATA_DIR/);
    expect(readRecord(f.configDir, "mov_1")?.state).toBe("switched");
  });
});

describe("搬家记录和两个标记文件的组合（10.6）", () => {
  function rec(f: Fixture, state: RelocationRecord["state"]): RelocationRecord {
    const r: RelocationRecord = { version: 1, moveId: "mov_1", from: f.from, to: f.to, state, reason: null, createdAt: T, updatedAt: T, masterKey: null };
    writeRecord(f.configDir, r);
    // 搬家的进程已经没了（崩溃）：实例锁、库连接都放掉。旧目录还被锁着的是别的 OpenDots 正在搬家，不动（审查 E2-R2）
    f.db.close();
    f.lock.release();
    return r;
  }

  it("copying，新目录的 RELOCATING.json 不是这次的：不删它，记录改 failed，在旧目录启动", () => {
    const f = fixture();
    rec(f, "copying");
    mkdirSync(f.to);
    writeRelocating(f.to, { version: 1, moveId: "mov_other", from: f.from });
    expect(landsOn(f)).toBe(f.from);
    expect(existsSync(f.to)).toBe(true);
    expect(readRecord(f.configDir, "mov_1")?.state).toBe("failed");
  });

  it("verified，但新目录不在了：拒绝启动，什么都不改，报错列出记录、两个目录和指针", () => {
    const f = fixture();
    rec(f, "verified");
    expect(() => resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now })).toThrow(/搬家记录 mov_1（状态 verified）.*旧目录.*新目录.*指针/);
    expect(readRecord(f.configDir, "mov_1")?.state).toBe("verified");
    expect(readMovedTo(f.from)).toBeNull();
  });

  it("verified，新目录里的 RELOCATING.json 是别的搬家：拒绝启动", () => {
    const f = fixture();
    rec(f, "verified");
    mkdirSync(f.to);
    writeRelocating(f.to, { version: 1, moveId: "mov_other", from: f.from });
    expect(() => resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now })).toThrow(/对不上/);
  });

  it("verified，RELOCATING.json 已经删了、指针也写了，只差改记录：补成 switched，在新目录启动", () => {
    const f = fixture();
    rec(f, "verified");
    mkdirSync(f.to);
    const r = resolveStartupDataDir({ env: {}, home: join(f.root, "home"), configDir: f.configDir, now });
    expect(r.dataDir).toBe(f.to);
    expect(listRecords(f.configDir).map((x) => x.state)).toEqual(["switched"]);
  });

  it("done、failed 的不管", () => {
    const f = fixture();
    rec(f, "failed");
    expect(landsOn(f)).toBe(f.from);
    expect(lstatSync(f.from).isDirectory()).toBe(true);
  });
});
