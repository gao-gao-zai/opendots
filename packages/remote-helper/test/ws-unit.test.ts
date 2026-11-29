// SPDX-License-Identifier: GPL-3.0-or-later
// G2：助手的 ws.unlockIndex、ws.removeWorktreeDir 的核对（m7-spec 6.2–6.4）。不跑 git：只看路径、锁、时间的判断。
// 都在临时目录里，不碰真的 home。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitRunner } from "../src/platform/git.ts";
import { WsOps } from "../src/platform/ws.ts";
import { instanceLayout } from "../src/proc/layout.ts";
import { type Handler, OpError } from "../src/protocol/rpc.ts";
import { WS_ERROR } from "../src/protocol/schema.ts";
import { isLinux, randHex } from "./proc-fixtures.ts";

const bases: string[] = [];
afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});

interface Rig {
  wtRoot: string;
  git: GitRunner;
  op: (name: "ws.unlockIndex" | "ws.removeWorktreeDir", params: unknown) => Promise<unknown>;
}

function rig(o: { platformClean?: boolean; startedAtMs?: number } = {}): Rig {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "odr-ws-")));
  bases.push(base);
  const layout = instanceLayout(join(base, ".opendots-remote"), randHex());
  mkdirSync(layout.worktreesDir, { recursive: true });
  // 这些用例不该跑到平台 git：后端一取就失败
  const git = new GitRunner({
    backend: () => {
      throw new Error("不该跑 git");
    },
    log: () => {},
    settingsGit: null,
  });
  const ws = new WsOps({ layout, git, log: () => {}, startedAtMs: o.startedAtMs ?? Date.now(), platformClean: async () => o.platformClean ?? true });
  const hs = ws.handlers();
  const ctx = { id: 1, signal: new AbortController().signal };
  return { wtRoot: layout.worktreesDir, git, op: (name, params) => (hs[name] as Handler)(params, ctx) };
}

/** 一个有 `.git` 目录和 index.lock 的 worktree 目录；锁的时间放到 ageMs 以前。 */
function withLock(dir: string, ageMs: number): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  const lock = join(dir, ".git", "index.lock");
  writeFileSync(lock, "");
  const t = (Date.now() - ageMs) / 1000;
  utimesSync(lock, t, t);
  return lock;
}

const code = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof OpError ? e.code : String(e)));

describe.runIf(isLinux)("ws.unlockIndex", () => {
  it("stale：上一个助手的平台 git 确认结束、锁早于这次起来、没有平台 git 在跑，才删", async () => {
    const r = rig();
    const wt = join(r.wtRoot, "prj_1", "ws_1");
    const lock = withLock(wt, 60_000);
    expect(await r.op("ws.unlockIndex", { path: wt, mode: "stale" })).toEqual({ found: [lock], removed: [lock], kept: null });
    expect(existsSync(lock)).toBe(false);
    // 没有锁
    expect(await r.op("ws.unlockIndex", { path: wt, mode: "stale" })).toEqual({ found: [], removed: [], kept: null });
  });

  it("stale：锁是这次起来以后才有的、有平台 git 在跑、确认不了上一个助手的平台 git 结束，都不删", async () => {
    const started = Date.now() - 30_000;
    const r = rig({ startedAtMs: started });
    const wt = join(r.wtRoot, "prj_1", "ws_1");
    const lock = withLock(wt, 1_000);
    expect(await r.op("ws.unlockIndex", { path: wt, mode: "stale" })).toMatchObject({ found: [lock], removed: [], kept: "锁文件是这次连上之后才出现的" });
    withLock(wt, 60_000);
    const leave = r.git.locks.enter(wt);
    expect(await r.op("ws.unlockIndex", { path: wt, mode: "stale" })).toMatchObject({ removed: [], kept: "这个目录里还有平台的 git 在跑" });
    leave();
    const unsure = rig({ platformClean: false });
    const wt2 = join(unsure.wtRoot, "prj_1", "ws_1");
    const lock2 = withLock(wt2, 60_000);
    expect(await unsure.op("ws.unlockIndex", { path: wt2, mode: "stale" })).toMatchObject({ found: [lock2], removed: [], kept: "没能确认上一次连接时平台的 git 都已结束" });
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(lock2)).toBe(true);
  });

  it("stale 只处理 worktrees 下面的（你的项目目录不碰）", async () => {
    const r = rig();
    const mine = join(r.wtRoot, "..", "..", "..", "..", "proj");
    withLock(mine, 60_000);
    expect(await code(r.op("ws.unlockIndex", { path: realpathSync(mine), mode: "stale" }))).toBe(WS_ERROR.outsideWorktrees);
    expect(await code(r.op("ws.unlockIndex", { path: r.wtRoot, mode: "stale" }))).toBe(WS_ERROR.outsideWorktrees);
  });

  it("owned：只删证据里记下的那个锁；没有记下的不删", async () => {
    const r = rig();
    const wt = join(r.wtRoot, "prj_1", "ws_1");
    const lock = withLock(wt, 60_000);
    expect(await r.op("ws.unlockIndex", { path: wt, mode: "owned" })).toMatchObject({ found: [lock], removed: [], kept: "不能证明是平台被结束的 git 留下的" });
    // 平台的 git 被杀（之前没有锁，之后有）：记下
    rmSync(lock);
    const leave = r.git.locks.enter(wt);
    withLock(wt, 0);
    await r.git.locks.noteKilled(wt, null);
    expect(await r.op("ws.unlockIndex", { path: wt, mode: "owned" })).toMatchObject({ removed: [], kept: "这个目录里还有平台的 git 在跑" });
    leave();
    expect(await r.op("ws.unlockIndex", { path: wt, mode: "owned" })).toEqual({ found: [lock], removed: [lock], kept: null });
    expect(existsSync(lock)).toBe(false);
  });
});

describe.runIf(isLinux)("ws.removeWorktreeDir 的核对", () => {
  const params = (p: string) => ({ binary: "/usr/bin/git", env: { PATH: "/usr/bin:/bin" }, projectRoot: "/nonexistent/proj", path: p });

  it("只许删 worktrees 下面的；路径上有符号链接的拒绝；不在了返回 false", async () => {
    const r = rig();
    expect(await code(r.op("ws.removeWorktreeDir", params(r.wtRoot)))).toBe(WS_ERROR.outsideWorktrees);
    expect(await code(r.op("ws.removeWorktreeDir", params(join(r.wtRoot, "..", "tmp", "x"))))).toBe(WS_ERROR.outsideWorktrees);
    expect(await r.op("ws.removeWorktreeDir", params(join(r.wtRoot, "prj_1", "gone")))).toEqual({ removed: false });
    // worktrees/prj_link -> 外面的目录：经它删东西拒绝
    const outside = join(r.wtRoot, "..", "..", "..", "..", "outside");
    mkdirSync(join(outside, "ws_1"), { recursive: true });
    writeFileSync(join(outside, "ws_1", "keep.txt"), "x");
    symlinkSync(outside, join(r.wtRoot, "prj_link"));
    expect(await code(r.op("ws.removeWorktreeDir", params(join(r.wtRoot, "prj_link", "ws_1"))))).toBe("not_directory");
    expect(existsSync(join(outside, "ws_1", "keep.txt"))).toBe(true);
  });

  it("符号链接本身只删链接；空目录直接删；证明不了是这个项目的 worktree 的不删", async () => {
    const r = rig();
    const target = join(r.wtRoot, "..", "..", "..", "..", "target");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep.txt"), "x");
    mkdirSync(join(r.wtRoot, "prj_1"));
    symlinkSync(target, join(r.wtRoot, "prj_1", "ws_link"));
    expect(await r.op("ws.removeWorktreeDir", params(join(r.wtRoot, "prj_1", "ws_link")))).toEqual({ removed: true });
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
    mkdirSync(join(r.wtRoot, "prj_1", "ws_empty"));
    expect(await r.op("ws.removeWorktreeDir", params(join(r.wtRoot, "prj_1", "ws_empty")))).toEqual({ removed: true });
    const other = join(r.wtRoot, "prj_1", "ws_other");
    mkdirSync(other);
    writeFileSync(join(other, "data.txt"), "x");
    expect(await code(r.op("ws.removeWorktreeDir", params(other)))).toBe(WS_ERROR.notProjectWorktree);
    expect(existsSync(join(other, "data.txt"))).toBe(true);
  });
});
