// SPDX-License-Identifier: GPL-3.0-or-later
// 审查 E2-R5（原来是 review-e2-ro-repro.mjs，用 nobody 用户跑）：数据目录里有只读目录（0555，比如 Go 的模块缓存）时，
// 不是 root 的用户复制、回滚、删旧目录都会失败。测试用钩子确认顺序，也覆盖 root 不受权限阻挡的情形：
// 往一个目录里写东西、从里面删东西的那一刻，这个目录自己能写；复制完才改成源目录的权限。
import { accessSync, constants, chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup as sqliteBackup } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { appendEvent } from "../../store/event-log.ts";
import { acquireInstanceLock, type InstanceLock } from "../instance-lock.ts";
import { removeTree } from "./cleanup.ts";
import { copyDataDir, verifyCopy } from "./copy.ts";
import { readRecord } from "./records.ts";
import { relocate, SimulatedCrash } from "./relocate.ts";
import { recoverUnfinishedMoves } from "./switch.ts";

const roots: string[] = [];
const dbs: Db[] = [];
const locks: InstanceLock[] = [];
afterEach(() => {
  for (const l of locks.splice(0)) l.release();
  for (const d of dbs.splice(0)) d.close();
  const failures: string[] = [];
  for (const r of roots.splice(0)) removeTree(r, failures);
  expect(failures).toEqual([]);
});

const writable = (dir: string) => {
  if (process.platform !== "win32") return (statSync(dir).mode & 0o200) !== 0;
  try { accessSync(dir, constants.W_OK); return true; } catch { return false; }
};

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rv-ro-")));
  roots.push(root);
  const from = join(root, "from");
  const to = join(root, "to");
  mkdirSync(from, { mode: 0o700 });
  const lock = acquireInstanceLock(from);
  locks.push(lock);
  const db = openDatabase(join(from, "opendots.db"));
  dbs.push(db);
  appendEvent(db, { eventId: "evt_1", body: { type: "settings.updated", payload: {} } as never, commandId: "cmd_1", occurredAt: "2026-11-19T00:00:00.000Z" });
  // 只读目录，里面还有一层只读目录
  const pkg = join(from, "worktrees", "ws", "gomod", "pkg@v1");
  mkdirSync(join(pkg, "sub"), { recursive: true });
  writeFileSync(join(pkg, "a.go"), "package a\n");
  writeFileSync(join(pkg, "sub", "b.go"), "package b\n");
  chmodSync(join(pkg, "sub"), 0o555);
  chmodSync(pkg, 0o555);
  return { root, from, to, db, lock, pkg };
}

it("复制：目录先按自己能写的权限建，里面的东西写完才改成源目录的权限（0555）", async () => {
  const f = fixture();
  mkdirSync(f.to, { mode: 0o700 });
  const bad: string[] = [];
  const r = await copyDataDir({
    from: f.from,
    to: f.to,
    db: f.db.raw,
    backup: (d, dest) => sqliteBackup(d, dest),
    onCreated: (rel) => {
      // 建这一项的时候，上级目录（在目标里）得是自己能写的
      const parent = dirname(join(f.to, ...rel.split("/")));
      if (!writable(parent)) bad.push(rel);
    },
  });
  expect(bad).toEqual([]);
  if (process.platform !== "win32") expect(statSync(join(f.to, "worktrees", "ws", "gomod", "pkg@v1")).mode & 0o777).toBe(0o555);
  if (process.platform !== "win32") expect(statSync(join(f.to, "worktrees", "ws", "gomod", "pkg@v1", "sub")).mode & 0o777).toBe(0o555);
  await verifyCopy({ from: f.from, to: f.to, result: r });
});

it("回滚（复制时崩溃、下次启动）：删只读目录里的东西之前先把它改成能写", async () => {
  const f = fixture();
  let n = 0;
  await expect(
    relocate({
      moveId: "mov_1",
      from: f.from,
      to: f.to,
      configDir: join(f.root, "config"),
      now: () => new Date(Date.UTC(2026, 10, 19, 0, 0, ++n)).toISOString(),
      db: f.db.raw,
      quiesce: async () => {},
      worktrees: () => [],
      masterKey: null,
      newMasterKeyFile: join(f.root, "k"),
      requestRestart: () => {},
      totalBytes: 1,
      signal: new AbortController().signal,
      log: { info() {}, warn() {}, error() {} },
      hooks: { crash: (p) => { if (p === "after_copy") throw new SimulatedCrash(p); } },
    }),
  ).rejects.toThrow(SimulatedCrash);
  f.db.close();
  f.lock.release();
  const copied = join(f.to, "worktrees", "ws", "gomod", "pkg@v1");
  if (process.platform !== "win32") expect(statSync(copied).mode & 0o777).toBe(0o555);
  const bad: string[] = [];
  recoverUnfinishedMoves({ configDir: join(f.root, "config"), now: () => new Date().toISOString(), hooks: { beforeRemove: (p) => { if (p !== f.to && !writable(dirname(p))) bad.push(p); } } });
  expect(bad).toEqual([]);
  expect(existsSync(f.to)).toBe(false);
  expect(readRecord(join(f.root, "config"), "mov_1")?.state).toBe("failed");
});

it("删旧目录（removeTree）：删只读目录里的东西之前先把它改成能写", () => {
  const f = fixture();
  const bad: string[] = [];
  const failures: string[] = [];
  f.db.close();
  f.lock.release();
  removeTree(f.from, failures, { beforeRemove: (p) => { if (p !== f.from && !writable(dirname(p))) bad.push(p); } });
  expect(failures).toEqual([]);
  expect(bad).toEqual([]);
  expect(existsSync(f.from)).toBe(false);
});
