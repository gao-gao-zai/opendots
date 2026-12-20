// SPDX-License-Identifier: GPL-3.0-or-later
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkpointCommit } from "./checkpoint.ts";
import type { CheckpointInput } from "./checkpoint.ts";
import { scopeCheck } from "./scope.ts";
import { initRepo, makeTestEnv, rawGit, write } from "./test-helpers.ts";
import type { TestEnv } from "./test-helpers.ts";
import { createWorktree } from "./worktree.ts";

let env: TestEnv;
let root: string;
let ws: string;
let start: string;
beforeEach(async () => {
  env = makeTestEnv();
  root = initRepo(env, "project", { "README.md": "# hi\n", "src/auth/a.ts": "a\n", "src/db/b.ts": "b\n" });
  const w = await createWorktree({
    git: env.git,
    projectRoot: root,
    worktreesDir: path.join(env.dir, "wt"),
    projectId: "prj_1",
    workspaceId: "ws_1",
    workOrderId: "wo_1",
    shortName: "x",
    baseRef: null,
    defaultBranch: "main",
  });
  ws = w.path;
  start = w.headCommit as string;
});
afterEach(() => env.cleanup());

const cp = (over: Partial<CheckpointInput> = {}) =>
  checkpointCommit({
    git: env.git,
    path: ws,
    agentId: "ag_1",
    turnId: "agt_1",
    turnOrdinal: 3,
    marker: "turn",
    artifacts: [],
    maxNewFileMB: 50,
    isPlatformWorktree: true,
    ...over,
  });

describe("checkpointCommit（6.2）", () => {
  it("提交全部改动，提交信息带 OpenDots-Turn 一行", async () => {
    write(ws, "src/auth/a.ts", "changed\n");
    write(ws, "new dir/n.txt", "n\n");
    const r = await cp();
    expect(r.skipped).toBeNull();
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(r.head).toBe(r.commit);
    expect(rawGit(env, ws, ["log", "-1", "--format=%B"]).trim()).toBe("opendots checkpoint: ag_1 turn 3\n\nOpenDots-Turn: agt_1");
    expect(rawGit(env, ws, ["status", "--porcelain"])).toBe("");
    // 平台的提交不动起点分支以外的东西
    expect(rawGit(env, root, ["rev-parse", "main"]).trim()).toBe(start);
  });

  it("没有改动跳过；重放时 HEAD 已带同一行就不再提交", async () => {
    expect(await cp()).toMatchObject({ commit: null, skipped: "no_changes", head: start });
    write(ws, "x.txt", "x\n");
    const first = await cp();
    write(ws, "y.txt", "y\n");
    const again = await cp();
    expect(again).toMatchObject({ commit: null, skipped: "already_committed", head: first.commit });
    // 停止时的那一次用 OpenDots-Stop，和这一轮正常的检查点区分开
    const stop = await cp({ marker: "stop" });
    expect(stop.skipped).toBeNull();
    expect(rawGit(env, ws, ["log", "-1", "--format=%B"])).toContain("OpenDots-Stop: agt_1");
    expect(await cp({ marker: "stop" })).toMatchObject({ skipped: "already_committed" });
  });

  it("停止时复核先返回的原轮提交，仅在工作区无遗漏、同一轮和同一 HEAD 时采用", async () => {
    write(ws, "turn.txt", "done\n");
    const pendingTurnCommit = (await cp()).commit!;
    const stop = { marker: "stop" as const, pendingTurnCommit };
    expect((await cp({ ...stop, turnId: "other" })).skipped).toBe("no_changes");
    expect((await cp({ ...stop, pendingTurnCommit: start })).skipped).toBe("no_changes");
    expect((await cp(stop)).skipped).toBe("already_committed");
    write(ws, "later.txt", "extra\n");
    expect((await cp({ ...stop, artifacts: ["later.txt"] })).skipped).toBe("no_changes");
    const last = await cp(stop);
    expect(last.commit).toBeTruthy();
    expect(last.commit).not.toBe(pendingTurnCommit);
  });

  it("不提交检查产物和超过上限的新文件，其余照常提交", async () => {
    write(ws, "src/auth/a.ts", "changed\n");
    write(ws, "coverage/lcov.info", "cov\n");
    write(ws, "dist/out.js", "x\n");
    writeFileSync(path.join(ws, "big.bin"), Buffer.alloc(2048));
    writeFileSync(path.join(ws, "README.md"), Buffer.alloc(4096)); // 已跟踪的大文件照常提交
    const r = await cp({ artifacts: ["coverage/", "dist/out.js"], maxNewFileMB: 1 / 1024 });
    expect(r.excludedArtifacts.sort()).toEqual(["coverage/lcov.info", "dist/out.js"]);
    expect(r.excludedLarge).toEqual(["big.bin"]);
    const files = rawGit(env, ws, ["show", "--name-only", "--format=", "HEAD"]).trim().split("\n").sort();
    expect(files).toEqual(["README.md", "src/auth/a.ts"]);
    // 排除的文件还在工作目录里，没被跟踪
    expect(rawGit(env, ws, ["status", "--porcelain", "-uall"]).split("\n").filter(Boolean).sort()).toEqual([
      "?? big.bin",
      "?? coverage/lcov.info",
      "?? dist/out.js",
    ]);
  });

  it("以前就在暂存区里的排除文件也从暂存区拿掉", async () => {
    write(ws, "coverage/c.txt", "c\n");
    write(ws, "ok.txt", "ok\n");
    rawGit(env, ws, ["add", "coverage/c.txt"]);
    await cp({ artifacts: ["coverage/c.txt"] });
    expect(rawGit(env, ws, ["show", "--name-only", "--format=", "HEAD"]).trim()).toBe("ok.txt");
  });

  it("不是平台建的 worktree 不提交", async () => {
    write(root, "z.txt", "z\n");
    const r = await cp({ path: root, isPlatformWorktree: false });
    expect(r).toEqual({ commit: null, skipped: "not_platform_worktree", head: start, excludedLarge: [], excludedArtifacts: [] });
    expect(rawGit(env, root, ["status", "--porcelain"])).toContain("z.txt");
  });
});

describe("scopeCheck（6.3）", () => {
  it("提交过的、未提交的、未跟踪的都算，检查产物不算", async () => {
    write(ws, "src/auth/a.ts", "1\n");
    await cp();
    write(ws, "src/db/b.ts", "2\n");
    write(ws, "src/auth/deep/new.ts", "3\n");
    write(ws, "docs/auth.md", "4\n");
    write(ws, "coverage/x", "5\n");
    rawGit(env, ws, ["rm", "-q", "--cached", "README.md"]);
    const r = await scopeCheck({ git: env.git, path: ws, startCommit: start, changeScope: ["src/auth/**", "docs/auth.md"], artifacts: ["coverage/"] });
    expect(r.declared).toBe(true);
    expect(r.changed).toEqual(["README.md", "docs/auth.md", "src/auth/a.ts", "src/auth/deep/new.ts", "src/db/b.ts"]);
    expect(r.outOfScope).toEqual(["README.md", "src/db/b.ts"]);
  });

  it("接力共用 worktree 时只算自己起点之后的", async () => {
    write(ws, "src/db/b.ts", "first agent\n");
    await cp();
    const second = rawGit(env, ws, ["rev-parse", "HEAD"]).trim();
    write(ws, "src/auth/a.ts", "second agent\n");
    const r = await scopeCheck({ git: env.git, path: ws, startCommit: second, changeScope: ["src/auth/**"], artifacts: [] });
    expect(r).toEqual({ changed: ["src/auth/a.ts"], outOfScope: [], declared: true });
  });

  it("没有声明范围时跳过", async () => {
    write(ws, "anything.txt", "x\n");
    expect(await scopeCheck({ git: env.git, path: ws, startCommit: start, changeScope: null, artifacts: [] })).toEqual({
      changed: ["anything.txt"],
      outOfScope: [],
      declared: false,
    });
  });
});
