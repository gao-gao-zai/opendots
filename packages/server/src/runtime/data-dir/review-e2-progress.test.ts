// SPDX-License-Identifier: GPL-3.0-or-later
// 审查 E2-HTTP-3：复制、核对的进度。数据库（backup() 出来的）算进已复制的字节数；总数不含 logs/ 和别的跳过的；
// 复制做完时到 100%，核对的总数和复制的一样（不跳）。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup as sqliteBackup } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { appendEvent } from "../../store/event-log.ts";
import { measureDataDir } from "./check.ts";
import { copyDataDir, copyTotalBytes, verifyCopy, type CopyProgress } from "./copy.ts";

const roots: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

it("进度：数据库算进去，logs/ 不算；复制完是 100%，核对的总数和复制的一样", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rv-prog-")));
  roots.push(root);
  const from = join(root, "from");
  const to = join(root, "to");
  mkdirSync(from, { mode: 0o700 });
  const db = openDatabase(join(from, "opendots.db"));
  dbs.push(db);
  for (let i = 1; i <= 200; i++) appendEvent(db, { eventId: `evt_${i}`, body: { type: "settings.updated", payload: { pad: "x".repeat(500) } } as never, commandId: `cmd_${i}`, occurredAt: "2026-11-19T00:00:00.000Z" });
  mkdirSync(join(from, "memory"));
  writeFileSync(join(from, "memory", "m.md"), "a".repeat(1000));
  mkdirSync(join(from, "logs"));
  writeFileSync(join(from, "logs", "server.log"), "l".repeat(50_000));
  mkdirSync(to, { mode: 0o700 });

  const sizes = measureDataDir(from);
  const files = copyTotalBytes(sizes.parts);
  expect(files).toBe(1000);
  const seen: CopyProgress[] = [];
  const r = await copyDataDir({ from, to, db: db.raw, backup: (d, dest) => sqliteBackup(d, dest), totalBytes: files, onProgress: (p) => seen.push(p) });
  expect(r.dbBytes).toBe(statSync(join(to, "opendots.db")).size);
  expect(r.dbBytes).toBeGreaterThan(0);
  expect(r.copiedBytes).toBe(r.dbBytes + 1000);
  const lastCopy = seen.at(-1)!;
  expect(lastCopy).toEqual({ phase: "copying", copiedBytes: r.copiedBytes, totalBytes: r.copiedBytes });
  // 数据库复制完的第一次进度就已经算上它了
  expect(seen[0]).toEqual({ phase: "copying", copiedBytes: r.dbBytes, totalBytes: r.copiedBytes });

  const verify: CopyProgress[] = [];
  await verifyCopy({ from, to, result: r, onProgress: (p) => verify.push(p) });
  expect(verify.every((p) => p.phase === "verifying" && p.totalBytes === r.copiedBytes)).toBe(true);
  expect(verify.at(-1)?.copiedBytes).toBe(r.copiedBytes);
});
