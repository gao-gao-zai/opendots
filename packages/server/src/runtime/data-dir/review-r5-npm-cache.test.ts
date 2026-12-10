// SPDX-License-Identifier: GPL-3.0-or-later
// 审查 R5：搬数据目录时不复制顶层的 npm-cache/（npm 的缓存，effects/runtimes.ts 的 npmCacheDir，能重新下载，可能很大）。
// 复制不碰它；进度的总字节数、空间检查不算它；核对第 1 步按跳过的去掉（复制以后源里的缓存变了也不算"源变了"）；
// 复制结果的 skipped 里列出来；旧目录里原样留着。只认顶层这一个，别处叫 npm-cache 的目录照常复制。
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { backup as sqliteBackup } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { npmCacheDir } from "../../effects/runtimes.ts";
import { appendEvent } from "../../store/event-log.ts";
import { checkTarget, measureDataDir, MIN_EXTRA_BYTES, requiredBytesFor, type CheckInput } from "./check.ts";
import { copyPlan } from "./cleanup.ts";
import { copyDataDir, copyTotalBytes, NOT_COPIED_TOP, notCopiedBytes, verifyCopy, type CopyProgress } from "./copy.ts";

const roots: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const CACHE_BYTES = 70_000 + 120;

/** 旧数据目录：数据库、memory/（1000 字节）、顶层的 npm-cache/（CACHE_BYTES）、worktree 里一个也叫 npm-cache 的目录（300 字节）、logs/。 */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rv-r5-")));
  roots.push(root);
  const from = join(root, "from");
  const to = join(root, "to");
  mkdirSync(from, { mode: 0o700 });
  const db = openDatabase(join(from, "opendots.db"));
  dbs.push(db);
  for (let i = 1; i <= 20; i++) appendEvent(db, { eventId: `evt_${i}`, body: { type: "settings.updated", payload: { pad: "x".repeat(100) } } as never, commandId: `cmd_${i}`, occurredAt: "2026-11-21T00:00:00.000Z" });
  mkdirSync(join(from, "memory"));
  writeFileSync(join(from, "memory", "m.md"), "a".repeat(1000));
  mkdirSync(join(from, "npm-cache", "_cacache", "content-v2"), { recursive: true });
  writeFileSync(join(from, "npm-cache", "_cacache", "content-v2", "blob"), Buffer.alloc(70_000, 7));
  mkdirSync(join(from, "npm-cache", "_logs"));
  writeFileSync(join(from, "npm-cache", "_logs", "debug-0.log"), "l".repeat(120));
  mkdirSync(join(from, "worktrees", "w1", "tool", "npm-cache"), { recursive: true });
  writeFileSync(join(from, "worktrees", "w1", "tool", "npm-cache", "keep.txt"), "k".repeat(300));
  mkdirSync(join(from, "logs"));
  writeFileSync(join(from, "logs", "server.log"), "s".repeat(500));
  mkdirSync(to, { mode: 0o700 });
  return { root, from, to, db };
}

/** 一棵目录树的相对路径 → 内容（文件）或 "dir"。 */
function tree(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of readdirSync(join(dir, rel)).sort()) {
    const r = rel === "" ? n : `${rel}/${n}`;
    const st = statSync(join(dir, r));
    if (st.isDirectory()) Object.assign(out, { [r]: "dir" }, tree(dir, r));
    else out[r] = `${st.size}:${st.mtimeMs}:${readFileSync(join(dir, r)).subarray(0, 8).toString("hex")}`;
  }
  return out;
}

describe("搬家不复制顶层的 npm-cache/（审查 R5）", () => {
  it("复制不碰它、进度不算它、结果里列出跳过了它、核对通过；worktree 里的 npm-cache 照常复制；旧目录原样留着", async () => {
    const { from, to, db } = setup();
    const cacheBefore = tree(join(from, "npm-cache"));

    // 进度的总数（service.ts 用 copyTotalBytes）：memory 的 1000 加 worktree 里的 300，不含 npm-cache、logs
    const sizes = measureDataDir(from);
    expect(sizes.parts.find((p) => p.name === "npm-cache")?.bytes).toBe(CACHE_BYTES);
    expect(copyTotalBytes(sizes.parts)).toBe(1300);
    expect(notCopiedBytes(sizes.parts)).toBe(CACHE_BYTES);

    const seen: CopyProgress[] = [];
    const r = await copyDataDir({ from, to, db: db.raw, backup: (d, dest) => sqliteBackup(d, dest), totalBytes: 1300, onProgress: (p) => seen.push(p) });
    expect(r.skipped).toEqual([{ rel: "npm-cache", reason: NOT_COPIED_TOP.get("npm-cache") }]);
    expect(r.copiedBytes).toBe(r.dbBytes + 1300);
    expect(seen.at(-1)).toEqual({ phase: "copying", copiedBytes: r.copiedBytes, totalBytes: r.copiedBytes });
    expect(seen.every((p) => p.totalBytes === r.copiedBytes)).toBe(true);
    expect(r.entries.some((e) => e.rel === "npm-cache" || e.rel.startsWith("npm-cache/"))).toBe(false);

    // 新位置：没有顶层的 npm-cache，worktree 里的在
    expect(readdirSync(to).sort()).toEqual(["memory", "opendots.db", "worktrees"]);
    expect(readFileSync(join(to, "worktrees", "w1", "tool", "npm-cache", "keep.txt"), "utf8")).toBe("k".repeat(300));

    // 核对通过，核对的总数也不算它
    const verify: CopyProgress[] = [];
    await verifyCopy({ from, to, result: r, onProgress: (p) => verify.push(p) });
    expect(verify.at(-1)).toEqual({ phase: "verifying", copiedBytes: r.copiedBytes, totalBytes: r.copiedBytes });

    // 旧目录里的原样留着（内容、大小、修改时间都没变）
    expect(tree(join(from, "npm-cache"))).toEqual(cacheBefore);
    // 崩溃后收拾新目录时认的"复制会写的东西"里也没有它
    const plan = copyPlan(from);
    expect([...plan.keys()].some((k) => k === "npm-cache" || k.startsWith("npm-cache/"))).toBe(false);
    expect(plan.get("worktrees/w1/tool/npm-cache/keep.txt")).toBe("file");
  });

  it("核对第 1 步按跳过的去掉：复制以后旧目录的 npm 缓存又变了（多了、改了、删了）也照样通过", async () => {
    const { from, to, db } = setup();
    const r = await copyDataDir({ from, to, db: db.raw, backup: (d, dest) => sqliteBackup(d, dest), totalBytes: 1300 });
    writeFileSync(join(from, "npm-cache", "_logs", "debug-1.log"), "new");
    writeFileSync(join(from, "npm-cache", "_cacache", "content-v2", "blob"), "changed");
    rmSync(join(from, "npm-cache", "_logs", "debug-0.log"));
    await expect(verifyCopy({ from, to, result: r })).resolves.toBeUndefined();
    // 别处的变化照样查得出来
    writeFileSync(join(from, "worktrees", "w1", "tool", "npm-cache", "keep.txt"), "changed!");
    await expect(verifyCopy({ from, to, result: r })).rejects.toThrow(/worktrees\/w1\/tool\/npm-cache\/keep\.txt/);
  });

  it("空间检查不算它：要的空间按不含 npm 缓存的大小算，不够时的原因里写明", () => {
    const { root, from } = setup();
    const sizes = measureDataDir(from);
    const need = requiredBytesFor(sizes.total - CACHE_BYTES);
    expect(need).toBe(Math.ceil((sizes.total - CACHE_BYTES) * 1.1) + MIN_EXTRA_BYTES);
    const base: CheckInput = {
      target: join(root, "new"),
      dataDir: from,
      source: "default",
      projects: [],
      worktrees: [],
      allowedDirs: [],
      configDir: join(root, "config"),
      masterKeyFile: join(root, "config", "master.key"),
      denyRead: [],
      env: { USERPROFILE: root },
      platform: process.platform,
      sizes,
      access: () => undefined,
    };
    const enough = checkTarget({ ...base, statfs: () => ({ type: 0xef53, bsize: 1, bavail: need }) });
    expect(enough).toMatchObject({ ok: true, requiredBytes: need });
    const short = checkTarget({ ...base, statfs: () => ({ type: 0xef53, bsize: 1, bavail: need - 1 }) });
    expect(short.problems.map((p) => p.code)).toEqual(["not_enough_space"]);
    expect(short.problems[0]!.message).toContain(`不算不复制的 npm 缓存 ${CACHE_BYTES} 字节`);
  });

  it("跳过的名字和装包时用的缓存目录是同一个（effects/runtimes.ts 的 npmCacheDir）", () => {
    expect(NOT_COPIED_TOP.has(basename(npmCacheDir("/d")))).toBe(true);
  });
});
