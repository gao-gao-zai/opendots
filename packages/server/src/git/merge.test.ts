// SPDX-License-Identifier: GPL-3.0-or-later
import { unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { conflictCheck, conflictFingerprint } from "./conflicts.ts";
import { applyMerge, MERGE_TARGET_BUSY, MERGE_TARGET_LOCKED, prepareMerge } from "./merge.ts";
import { commitAll, initRepo, makeTestEnv, rawGit, write } from "./test-helpers.ts";
import type { TestEnv } from "./test-helpers.ts";
import { createWorktree } from "./worktree.ts";

let env: TestEnv;
let root: string;
beforeEach(() => {
  env = makeTestEnv();
  root = initRepo(env, "project", { "README.md": "# hi\n", "shared.txt": "1\n2\n3\n" });
});
afterEach(() => env.cleanup());

/** 从 main 拉一个分支，改一个文件提交，回到 main。 */
function branch(name: string, file: string, content: string, from = "main"): string {
  rawGit(env, root, ["checkout", "-q", "-b", name, from]);
  write(root, file, content);
  const c = commitAll(env, root, name);
  rawGit(env, root, ["checkout", "-q", "main"]);
  return c;
}

const rev = (r: string) => rawGit(env, root, ["rev-parse", r]).trim();

it("legacy merges cannot import a managed checkpoint through another branch, descendant, tag or revision", async () => {
  const checkpoint = branch("managed", "owned.txt", "protected");
  rawGit(env, root, ["branch", "alias", checkpoint]);
  rawGit(env, root, ["tag", "shadow", checkpoint]);
  branch("child", "other.txt", "other", "managed");
  branch("unrelated", "public.txt", "ok");
  const prepare = (source: string) => prepareMerge({ git: env.git, projectRoot: root, source, target: "main",
    passedTrees: [], protectedCheckpoints: [checkpoint] });
  for (const name of ["alias", "child", "shadow", "managed^0", "refs/heads/managed", checkpoint])
    await expect(prepare(name)).rejects.toThrow();
  expect((await prepare("unrelated")).conflicted).toBe(false);
});

it("approval for B does not authorize an ancestor from A unless the target already contains it", async () => {
  const prior = branch("order-A", "private.txt", "unapproved");
  const sourceCommit = branch("order-B", "approved.txt", "approved", "order-A");
  rawGit(env, root, ["branch", "release", "main"]);
  const prepare = () => prepareMerge({ git: env.git, projectRoot: root, source: "order-B", target: "release",
    approved: { source: "order-B", sourceCommit, targetCommit: rev("release"), authorize: () => {} },
    passedTrees: [], protectedCheckpoints: [prior] });
  await expect(prepare()).rejects.toThrow("批准范围之外");
  expect(rev("release")).toBe(rev("main"));
  rawGit(env, root, ["branch", "-f", "release", prior]);
  expect((await prepare()).conflicted).toBe(false);
});

it("checks both refs atomically and never repeats an uncertain managed update", async () => {
  const sourceCommit = branch("topic", "feature.txt", "yes");
  rawGit(env, root, ["branch", "release", "main"]);
  const targetCommit = rev("release");
  const approved = { source: "topic", sourceCommit, targetCommit, authorize: () => {} };
  const prepared = await prepareMerge({ git: env.git, projectRoot: root, source: "topic", target: "release", passedTrees: [], approved });
  const input = { git: env.git, projectRoot: root, target: "release", oldTarget: targetCommit,
    mergeCommit: prepared.mergeCommit!, isWriteLockFree: true };
  expect((await applyMerge({ ...input, approved: { ...approved, reconcileOnly: true } })).outcome).toBe("dirty");
  expect(rev("release")).toBe(targetCommit);
  rawGit(env, root, ["branch", "-f", "topic", targetCommit]);
  expect((await applyMerge({ ...input, approved: { ...approved, reconcileOnly: false } })).outcome).toBe("stale");
  expect(rev("release")).toBe(targetCommit);
  rawGit(env, root, ["branch", "-f", "topic", sourceCommit]);
  expect((await applyMerge({ ...input, approved: { ...approved, reconcileOnly: false } })).outcome).toBe("merged");
  expect(rev("release")).toBe(prepared.mergeCommit);
  expect((await applyMerge({ ...input, approved: { ...approved, reconcileOnly: true } })).outcome).toBe("merged");
});

describe("conflictCheck（6.6）", () => {
  it("每对活动分支以及每个分支和目标分支，只报有冲突的", async () => {
    branch("a", "shared.txt", "1\nA\n3\n");
    branch("b", "shared.txt", "1\nB\n3\n");
    branch("c", "other.txt", "c\n");
    write(root, "shared.txt", "1\nMAIN\n3\n");
    commitAll(env, root, "main moves");
    const r = await conflictCheck({ git: env.git, projectRoot: root, branches: ["c", "b", "a", "gone"], targetBranch: "main" });
    const pairs = r.conflicts.map((c) => `${c.branchA}|${c.branchB}|${c.files.join(",")}`).sort();
    expect(pairs).toEqual(["a|b|shared.txt", "a|main|shared.txt", "b|main|shared.txt"]);
    const ab = r.conflicts.find((c) => c.branchA === "a" && c.branchB === "b");
    expect(ab?.fingerprint).toBe(conflictFingerprint("b", "a", ["shared.txt"]));
    expect(ab?.fingerprint).not.toBe(conflictFingerprint("a", "b", ["shared.txt", "x"]));
    // 只读：不碰工作目录
    expect(rawGit(env, root, ["status", "--porcelain"])).toBe("");
  });

  it("没有冲突时为空", async () => {
    branch("a", "x.txt", "x\n");
    branch("b", "y.txt", "y\n");
    expect(await conflictCheck({ git: env.git, projectRoot: root, branches: ["a", "b"], targetBranch: "main" })).toEqual({ conflicts: [] });
  });
});

describe("prepareMerge（6.6 第 1 步）", () => {
  it("没有冲突：生成合并提交，不移动任何分支", async () => {
    const src = branch("feat", "f.txt", "f\n");
    write(root, "m.txt", "m\n");
    const old = commitAll(env, root, "main moves");
    const r = await prepareMerge({ git: env.git, projectRoot: root, source: "feat", target: "main", passedTrees: [] });
    expect(r).toMatchObject({ conflicted: false, conflictFiles: [], oldTarget: old, skipCheck: false, checkedOutAt: root });
    expect(rev("main")).toBe(old);
    expect(rawGit(env, root, ["log", "-1", "--format=%P|%s", r.mergeCommit as string]).trim()).toBe(`${old} ${src}|Merge feat into main (OpenDots)`);
    expect(rev(`${r.mergeCommit}^{tree}`)).toBe(r.tree);
    expect(rawGit(env, root, ["log", "-1", "--format=%an", r.mergeCommit as string]).trim()).toBe("OpenDots");
  });

  it("有冲突：列出冲突文件", async () => {
    branch("feat", "shared.txt", "1\nF\n3\n");
    write(root, "shared.txt", "1\nM\n3\n");
    commitAll(env, root, "main");
    const r = await prepareMerge({ git: env.git, projectRoot: root, source: "feat", target: "main", passedTrees: [] });
    expect(r).toMatchObject({ conflicted: true, conflictFiles: ["shared.txt"], mergeCommit: null, tree: null });
  });

  it("目标分支没动过时，合并树和分支的树相同，检查过就跳过", async () => {
    const src = branch("feat", "f.txt", "f\n");
    const r = await prepareMerge({ git: env.git, projectRoot: root, source: "feat", target: "main", passedTrees: [rev(`${src}^{tree}`)] });
    expect(r.skipCheck).toBe(true);
    expect(r.tree).toBe(rev(`${src}^{tree}`));
  });

  it("合并树和目标分支现在的树相同时也跳过检查", async () => {
    branch("same", "shared.txt", "1\nX\n3\n");
    write(root, "shared.txt", "1\nX\n3\n");
    commitAll(env, root, "same change on main");
    const r = await prepareMerge({ git: env.git, projectRoot: root, source: "same", target: "main", passedTrees: [] });
    expect(r).toMatchObject({ conflicted: false, skipCheck: true, tree: rev("main^{tree}") });
    expect(r.mergeCommit).not.toBe(rev("main"));
  });

  it("分支已经包含在目标里：不生成新提交", async () => {
    branch("old", "o.txt", "o\n");
    rawGit(env, root, ["merge", "-q", "--no-edit", "old"]);
    const r = await prepareMerge({ git: env.git, projectRoot: root, source: "old", target: "main", passedTrees: [] });
    expect(r).toMatchObject({ conflicted: false, mergeCommit: rev("main"), skipCheck: true });
  });
});

describe("applyMerge（6.6 第 3 步）", () => {
  async function prepared(target = "main") {
    branch("feat", "f.txt", "f\n");
    return prepareMerge({ git: env.git, projectRoot: root, source: "feat", target, passedTrees: [] });
  }

  it("目标分支没有签出：带旧值的 update-ref；重放返回 merged；旧值对不上返回 stale", async () => {
    const p = await prepared();
    rawGit(env, root, ["checkout", "-q", "--detach"]);
    const base = { git: env.git, projectRoot: root, target: "main", mergeCommit: p.mergeCommit as string, oldTarget: p.oldTarget as string, isWriteLockFree: true };
    expect(await applyMerge(base)).toEqual({ outcome: "merged", mergeCommit: p.mergeCommit, message: null });
    expect(rev("main")).toBe(p.mergeCommit);
    expect(await applyMerge(base)).toMatchObject({ outcome: "merged" });

    rawGit(env, root, ["checkout", "-q", "main"]);
    branch("feat2", "g.txt", "g\n");
    const p2 = await prepareMerge({ git: env.git, projectRoot: root, source: "feat2", target: "main", passedTrees: [] });
    write(root, "h.txt", "h\n");
    commitAll(env, root, "someone else");
    rawGit(env, root, ["checkout", "-q", "--detach"]);
    const r = await applyMerge({ ...base, mergeCommit: p2.mergeCommit as string, oldTarget: p2.oldTarget as string });
    expect(r.outcome).toBe("stale");
  });

  it("签出在项目目录里：干净、HEAD 没变时快进", async () => {
    const p = await prepared();
    const r = await applyMerge({ git: env.git, projectRoot: root, target: "main", mergeCommit: p.mergeCommit as string, oldTarget: p.oldTarget as string, isWriteLockFree: true });
    expect(r.outcome).toBe("merged");
    expect(rev("HEAD")).toBe(p.mergeCommit);
    expect(rawGit(env, root, ["status", "--porcelain"])).toBe("");
  });

  it("签出的目录不干净返回 dirty，HEAD 变了返回 head_moved，被占着返回 target_busy", async () => {
    const p = await prepared();
    const base = { git: env.git, projectRoot: root, target: "main", mergeCommit: p.mergeCommit as string, oldTarget: p.oldTarget as string, isWriteLockFree: true };
    expect(await applyMerge({ ...base, isWriteLockFree: false })).toMatchObject({ outcome: "dirty", message: expect.stringMatching(new RegExp(`^${MERGE_TARGET_BUSY}`)) });

    write(root, "README.md", "local edit\n");
    expect(await applyMerge(base)).toMatchObject({ outcome: "dirty", message: expect.stringContaining("合并前请先处理工作目录") });
    rawGit(env, root, ["checkout", "--", "README.md"]);

    // 未跟踪的文件不挡快进
    write(root, "scratch.txt", "s\n");
    write(root, "x.txt", "x\n");
    commitAll(env, root, "user commit");
    expect(await applyMerge(base)).toMatchObject({ outcome: "head_moved" });
    expect(rev("main")).not.toBe(p.mergeCommit);
  });

  it("签出在 OpenDots 的 worktree 里：在那里快进；有残留 index.lock 时不合并", async () => {
    const w = await createWorktree({
      git: env.git,
      projectRoot: root,
      worktreesDir: path.join(env.dir, "wt"),
      projectId: "prj_1",
      workspaceId: "ws_1",
      workOrderId: "wo_1",
      shortName: "integ",
      baseRef: null,
      defaultBranch: "main",
    });
    const target = w.branch as string;
    branch("feat", "f.txt", "f\n");
    const p = await prepareMerge({ git: env.git, projectRoot: root, source: "feat", target, passedTrees: [] });
    expect(p.checkedOutAt).toBe(w.path);
    const gitDir = await env.git.repo(w.path).gitDir();
    writeFileSync(path.join(gitDir, "index.lock"), "");
    const base = { git: env.git, projectRoot: root, target, mergeCommit: p.mergeCommit as string, oldTarget: p.oldTarget as string, isWriteLockFree: true };
    expect(await applyMerge(base)).toMatchObject({ outcome: "dirty", message: expect.stringMatching(new RegExp(`^${MERGE_TARGET_LOCKED}`)) });
    rawGit(env, w.path, ["status"]); // 普通 git 读操作不受影响
    unlinkSync(path.join(gitDir, "index.lock"));
    expect(await applyMerge(base)).toMatchObject({ outcome: "merged" });
    expect(rawGit(env, w.path, ["rev-parse", "HEAD"]).trim()).toBe(p.mergeCommit);
  });
});
