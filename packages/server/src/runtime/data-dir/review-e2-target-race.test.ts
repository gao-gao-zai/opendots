// SPDX-License-Identifier: GPL-3.0-or-later
// 审查用（E2）：目标目录在检查之后、建目录之前被写进了东西。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { appendEvent } from "../../store/event-log.ts";
import { acquireInstanceLock, type InstanceLock } from "../instance-lock.ts";
import { relocate, type RestartRequestLike } from "./relocate.ts";

const roots: string[] = [];
const dbs: Db[] = [];
const locks: InstanceLock[] = [];
afterEach(() => {
  for (const l of locks.splice(0)) l.release();
  for (const d of dbs.splice(0)) d.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

it("a user file that lands in the (pre-existing, empty-at-check) target during quiesce is deleted when the move fails", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rv-toctou-")));
  roots.push(root);
  const from = join(root, "from");
  const to = join(root, "target");
  mkdirSync(from);
  mkdirSync(to); // 你事先建好的空目录：10.2 的检查通过
  locks.push(acquireInstanceLock(from));
  const db = openDatabase(join(from, "opendots.db"));
  dbs.push(db);
  appendEvent(db, { eventId: "evt_1", body: { type: "settings.updated", payload: {} } as never, commandId: "cmd_1", occurredAt: "2026-11-19T00:00:00.000Z" });
  writeFileSync(join(from, "a.txt"), "a");
  const restarts: RestartRequestLike[] = [];
  const out = await relocate({
    moveId: "mov_1",
    from,
    to,
    configDir: join(root, "config"),
    now: () => new Date().toISOString(),
    db: db.raw,
    // 静默要等 Agent 停下、总线空闲，可能要一会儿；这段时间里目标目录里出现了你的文件
    quiesce: async () => {
      writeFileSync(join(to, "precious.txt"), "user data that is not OpenDots'");
    },
    worktrees: () => [],
    masterKey: null,
    newMasterKeyFile: join(root, "keys", "master.key"),
    requestRestart: (r) => restarts.push(r),
    totalBytes: 1,
    signal: new AbortController().signal,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  // 目标里多了一个文件，核对不过（或者复制就失败），按失败处理
  expect(out.ok).toBe(false);
  // 只能删我们建的东西：你的文件要还在
  expect(existsSync(join(to, "precious.txt"))).toBe(true);
});
