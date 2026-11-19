// SPDX-License-Identifier: GPL-3.0-or-later
// 审查 E2-R4（原来是 review-e2-fsync-repro.mjs，用 strace 看）：复制过去的文件、目录在切换指针之前都 fsync 过。
// 不靠断电：复制里每 fsync 完一样东西调一次 hooks.copy.onFsync，第 6 步记录改 verified 之后（crash 钩子，不抛错）
// 记一个分界，核对新目录里每个普通文件、每个目录（连同根目录）都在分界之前 fsync 过。
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { appendEvent } from "../../store/event-log.ts";
import { acquireInstanceLock, type InstanceLock } from "../instance-lock.ts";
import { relocate } from "./relocate.ts";

const roots: string[] = [];
const dbs: Db[] = [];
const locks: InstanceLock[] = [];
afterEach(() => {
  for (const l of locks.splice(0)) l.release();
  for (const d of dbs.splice(0)) d.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

it("切换之前：每个复制过去的普通文件、每个目录（含根目录）都 fsync 过", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rv-fsync-")));
  roots.push(root);
  const from = join(root, "from");
  const to = join(root, "to");
  mkdirSync(join(from, "worktrees", "prj", "ws", "deep", "er"), { recursive: true, mode: 0o700 });
  locks.push(acquireInstanceLock(from));
  const db = openDatabase(join(from, "opendots.db"));
  dbs.push(db);
  appendEvent(db, { eventId: "evt_1", body: { type: "settings.updated", payload: {} } as never, commandId: "cmd_1", occurredAt: "2026-11-19T00:00:00.000Z" });
  writeFileSync(join(from, "worktrees", "prj", "ws", "important.txt"), "x".repeat(100_000));
  writeFileSync(join(from, "worktrees", "prj", "ws", "deep", "er", "b.txt"), "b");
  writeFileSync(join(from, "worktrees", "prj", "ws", "empty.txt"), "");
  mkdirSync(join(from, "outputs"));
  symlinkSync("../worktrees", join(from, "outputs", "link"));
  const events: string[] = [];
  let n = 0;
  const r = await relocate({
    moveId: "mov_1",
    from,
    to,
    configDir: join(root, "config"),
    now: () => new Date(Date.UTC(2026, 10, 19, 0, 0, ++n)).toISOString(),
    db: db.raw,
    quiesce: async () => {},
    worktrees: () => [],
    masterKey: null,
    newMasterKeyFile: join(root, "k"),
    requestRestart: () => events.push("RESTART"),
    totalBytes: 1,
    signal: new AbortController().signal,
    log: { info() {}, warn() {}, error() {} },
    hooks: {
      copy: { onFsync: (p) => events.push(p) },
      crash: (point) => {
        if (point === "after_verified") events.push("VERIFIED");
        if (point === "after_switch_2") events.push("POINTER");
      },
    },
  });
  expect(r.ok).toBe(true);
  const verified = events.indexOf("VERIFIED");
  expect(verified).toBeGreaterThan(0);
  expect(events.indexOf("POINTER")).toBeGreaterThan(verified);
  // 新目录里复制过去的普通文件和目录（数据库和它的 -wal、-shm 归 SQLite 管：backup() 自己 fsync；符号链接靠上级目录的 fsync）
  const expected = [to];
  for (const rel of readdirSync(to, { recursive: true }) as string[]) {
    if (/^opendots\.db(-wal|-shm|-journal)?$/.test(rel)) continue;
    const st = statSync(join(to, rel), { throwIfNoEntry: true });
    const abs = join(to, rel);
    if (rel.split("/").includes("link")) continue;
    if (st.isFile() || st.isDirectory()) expected.push(abs);
  }
  expect(expected.length).toBeGreaterThan(8);
  const missing = expected.filter((p) => {
    const i = events.indexOf(p);
    return i < 0 || i > verified;
  });
  expect(missing).toEqual([]);
  // 每个目录在它里面的东西之后才 fsync
  for (const p of expected) {
    if (!statSync(p).isDirectory()) continue;
    const di = events.indexOf(p);
    for (const q of expected) if (q.startsWith(`${p}/`)) expect(events.indexOf(q), `${q} 在 ${p} 之前`).toBeLessThan(di);
  }
});
