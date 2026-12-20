// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearStaleIndexLock, findIndexLock } from "./locks.ts";
import { parseStatusZ } from "./status.ts";
import { initRepo, makeTestEnv, rawGit, write } from "./test-helpers.ts";
import type { TestEnv } from "./test-helpers.ts";
import {
  addDetachedWorktree,
  baseBranchName,
  checkedOutAt,
  createWorktree,
  parseWorktreeListZ,
  removeWorktree,
  sanitizeShortName,
  verifyWorktree,
} from "./worktree.ts";
import type { CreateWorktreeInput } from "./worktree.ts";

let env: TestEnv;
let root: string;
beforeEach(() => {
  env = makeTestEnv();
  root = initRepo(env);
});
afterEach(() => env.cleanup());

function input(over: Partial<CreateWorktreeInput> = {}): CreateWorktreeInput {
  return {
    git: env.git,
    projectRoot: root,
    worktreesDir: path.join(env.dir, "data", "worktrees"),
    projectId: "prj_1",
    workspaceId: "ws_0000aaaabbbb",
    workOrderId: "wo_1",
    shortName: "auth",
    baseRef: null,
    defaultBranch: "main",
    ...over,
  };
}

describe("parseStatusZ", () => {
  it("解析改名、空格和未跟踪文件", () => {
    const out = "R  new name.txt\0old.txt\0 M src/a.ts\0?? d/e/f\0D  gone\0";
    expect(parseStatusZ(out)).toEqual([
      { x: "R", y: " ", path: "new name.txt", origPath: "old.txt" },
      { x: " ", y: "M", path: "src/a.ts", origPath: null },
      { x: "?", y: "?", path: "d/e/f", origPath: null },
      { x: "D", y: " ", path: "gone", origPath: null },
    ]);
  });
});

describe("分支名", () => {
  it("短名清理，缺省用工作区编号后 6 位", () => {
    expect(sanitizeShortName("Fix auth / login!")).toBe("Fix-auth-login");
    expect(sanitizeShortName("..")).toBeNull();
    expect(sanitizeShortName("a..b.lock")).toBe("a.b");
    expect(baseBranchName("wo_9", null, "ws_0000aaaabbbb")).toBe("opendots/wo_9-aabbbb");
    expect(baseBranchName(null, "x", "ws_1")).toBe("opendots/adhoc-x");
  });
});

describe("createWorktree（6.1）", () => {
  it("T05 任务专属工作区只认已校验的本地分支，不能改用标签、符号引用或修订表达式", async () => {
    rawGit(env, root, ["tag", "tag-only", "main"]);
    rawGit(env, root, ["symbolic-ref", "refs/heads/alias", "refs/heads/main"]);
    for (const baseRef of ["tag-only", "alias", "main~0"]) {
      await expect(createWorktree(input({ baseRef, exactBase: true }))).rejects.toThrow();
    }
    const w = await createWorktree(input({ baseRef: "main", exactBase: true }));
    expect(w.headCommit).toBe(rawGit(env, root, ["rev-parse", "main"]).trim());
  });

  it("在数据目录下新开 worktree，分支 opendots/<任务单>-<短名>，重名加 -2", async () => {
    const a = await createWorktree(input());
    expect(a.path).toBe(path.join(env.dir, "data", "worktrees", "prj_1", "ws_0000aaaabbbb"));
    expect(a.branch).toBe("opendots/wo_1-auth");
    expect(a.headCommit).toBe(rawGit(env, root, ["rev-parse", "main"]).trim());
    expect(existsSync(path.join(a.path, "README.md"))).toBe(true);

    const b = await createWorktree(input({ workspaceId: "ws_0000ccccdddd" }));
    expect(b.branch).toBe("opendots/wo_1-auth-2");
    const c = await createWorktree(input({ workspaceId: "ws_0000eeeeffff" }));
    expect(c.branch).toBe("opendots/wo_1-auth-3");
    expect(await checkedOutAt(env.git.repo(root), "opendots/wo_1-auth-2")).toBe(b.path);
  });

  it("可以指定起点分支（堆叠）", async () => {
    rawGit(env, root, ["checkout", "-q", "-b", "feature"]);
    write(root, "f.txt", "f\n");
    rawGit(env, root, ["add", "-A"]);
    rawGit(env, root, ["commit", "-q", "-m", "f"]);
    rawGit(env, root, ["checkout", "-q", "main"]);
    const w = await createWorktree(input({ baseRef: "feature", shortName: null }));
    expect(w.headCommit).toBe(rawGit(env, root, ["rev-parse", "feature"]).trim());
    expect(w.branch).toBe("opendots/wo_1-aabbbb");
    // 起点是分支时也不设上游
    expect(() => rawGit(env, root, ["config", `branch.${w.branch}.merge`])).toThrow();
  });

  it("重放：完整的直接返回；不完整的删掉重建并沿用分支名", async () => {
    const a = await createWorktree(input());
    write(a.path, "keep.txt", "agent work\n");
    const again = await createWorktree(input());
    expect(again).toEqual(a);
    expect(existsSync(path.join(a.path, "keep.txt"))).toBe(true);

    // 模拟 git worktree add 中途崩溃：留下 locked，索引还没写
    const gitDir = readFileSync(path.join(a.path, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
    writeFileSync(path.join(gitDir, "locked"), "initializing");
    rmSync(path.join(gitDir, "index"));
    expect((await verifyWorktree(env.git, root, a.path)).complete).toBe(false);
    const rebuilt = await createWorktree(input());
    expect(rebuilt.branch).toBe("opendots/wo_1-auth");
    expect((await verifyWorktree(env.git, root, a.path)).complete).toBe(true);
    expect(existsSync(path.join(a.path, "keep.txt"))).toBe(false);
  });

  it("重放：目录在但不是 worktree（残留目录）时删掉重建", async () => {
    const p = path.join(env.dir, "data", "worktrees", "prj_1", "ws_0000aaaabbbb");
    write(p, "junk.txt", "x");
    const w = await createWorktree(input());
    expect(w.branch).toBe("opendots/wo_1-auth");
    expect(existsSync(path.join(p, "junk.txt"))).toBe(false);
  });

  it("重放：目录被删掉但登记还在", async () => {
    const a = await createWorktree(input());
    rmSync(a.path, { recursive: true, force: true });
    const b = await createWorktree(input());
    expect(b.branch).toBe("opendots/wo_1-auth");
    expect(existsSync(path.join(b.path, "README.md"))).toBe(true);
  });

  it("removeWorktree 删掉目录和登记，分支保留；不能删项目根目录", async () => {
    const a = await createWorktree(input());
    write(a.path, "dirty.txt", "x");
    await removeWorktree(env.git, root, a.path);
    expect(existsSync(a.path)).toBe(false);
    expect(rawGit(env, root, ["worktree", "list"])).not.toContain("ws_0000aaaabbbb");
    expect(rawGit(env, root, ["branch", "--list", "opendots/*"])).toContain("opendots/wo_1-auth");
    await removeWorktree(env.git, root, a.path); // 再删一次也没事
    await expect(removeWorktree(env.git, root, root)).rejects.toMatchObject({ kind: "unsafe_repo" });
  });

  it("合并用的临时 worktree：分离 HEAD，可重放", async () => {
    const head = rawGit(env, root, ["rev-parse", "HEAD"]).trim();
    const p = path.join(env.dir, "data", "worktrees", "prj_1", "merge_tmp");
    await addDetachedWorktree(env.git, root, p, head);
    await addDetachedWorktree(env.git, root, p, head);
    const entry = parseWorktreeListZ(rawGit(env, root, ["worktree", "list", "--porcelain", "-z"])).find((e) => path.normalize(e.path) === p);
    expect(entry).toMatchObject({ head, detached: true, branch: null });
    await removeWorktree(env.git, root, p);
    expect(existsSync(p)).toBe(false);
  });
});

describe("index.lock（6.7）", () => {
  it("确认没有存活的平台 git 进程时才删", async () => {
    const w = await createWorktree(input());
    const repo = env.git.repo(w.path);
    expect(await findIndexLock(repo)).toBeNull();
    const gitDir = await repo.gitDir();
    writeFileSync(path.join(gitDir, "index.lock"), "");
    expect(await clearStaleIndexLock(repo, { platformGitAlive: true })).toEqual({ found: [path.join(gitDir, "index.lock")], removed: [] });
    expect(existsSync(path.join(gitDir, "index.lock"))).toBe(true);
    const r = await clearStaleIndexLock(repo, { platformGitAlive: false });
    expect(r.removed).toEqual([path.join(gitDir, "index.lock")]);
    expect(existsSync(path.join(gitDir, "index.lock"))).toBe(false);
  });
});
