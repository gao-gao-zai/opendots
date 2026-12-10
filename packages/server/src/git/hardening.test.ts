// SPDX-License-Identifier: GPL-3.0-or-later
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkpointCommit } from "./checkpoint.ts";
import { mergeTree } from "./conflicts.ts";
import { Git, GitError, minimalGitEnv, neutralizingConfig, parseConfigZ, parseGitVersion } from "./git.ts";
import { applyMerge, prepareMerge } from "./merge.ts";
import { gitStatus } from "./status.ts";
import { initRepo, makeTestEnv, rawGit, write } from "./test-helpers.ts";
import type { TestEnv } from "./test-helpers.ts";
import { createWorktree } from "./worktree.ts";

let env: TestEnv;
beforeEach(() => {
  env = makeTestEnv();
});
afterEach(() => env.cleanup());

/** 在仓库里埋好恶意的 hooks、fsmonitor、过滤器和合并驱动；它们一旦执行就在 pwn 目录里留下文件。 */
function plantTraps(root: string): string {
  const pwn = path.join(env.dir, "pwn").replaceAll("\\", "/");
  mkdirSync(pwn, { recursive: true });
  const script = (name: string) => {
    const p = path.join(env.dir, `${name}.sh`);
    write(env.dir, `${name}.sh`, `#!/bin/sh\ntouch '${pwn}/${name}'\ncat\n`);
    chmodSync(p, 0o755);
    return p.replaceAll("\\", "/");
  };
  const hooks = ["pre-commit", "commit-msg", "prepare-commit-msg", "post-commit", "reference-transaction", "post-checkout", "post-merge", "post-index-change"];
  for (const h of hooks) {
    write(root, `.git/hooks/${h}`, `#!/bin/sh\ntouch '${pwn}/hook-${h}'\n`);
    chmodSync(path.join(root, ".git/hooks", h), 0o755);
  }
  const cfg = (k: string, v: string) => rawGit(env, root, ["config", k, v]);
  cfg("core.fsmonitor", script("fsmonitor"));
  cfg("filter.evil.clean", script("clean"));
  cfg("filter.evil.smudge", script("smudge"));
  cfg("filter.evil.process", script("process"));
  cfg("filter.evil.required", "true");
  cfg("filter.Odd.Name.clean", script("clean2"));
  cfg("merge.evilmerge.driver", `${script("mergedriver")} %O %A %B; exit 1`);
  cfg("diff.evil.textconv", script("textconv"));
  write(root, ".gitattributes", "*.txt filter=evil diff=evil\n*.dat filter=Odd.Name\n*.c merge=evilmerge\n");
  return pwn;
}

const fired = (pwn: string) => readdirSync(pwn).sort();

describe("git 加固（6.7）", () => {
  it("没有加固时这些陷阱确实会触发（证明测试有效）", () => {
    const root = initRepo(env);
    const pwn = plantTraps(root);
    write(root, "a.txt", "hello\n");
    rawGit(env, root, ["status", "--porcelain"]);
    expect(() => rawGit(env, root, ["add", "-A"])).toThrow(/clean filter 'evil' failed/);
    rawGit(env, root, ["commit", "-q", "--allow-empty", "-m", "x"]);
    expect(fired(pwn)).toEqual(expect.arrayContaining(["process", "fsmonitor", "hook-pre-commit", "hook-post-commit"]));
  });

  it("status、add、commit、worktree add、merge-tree、update-ref 都不执行 hooks、fsmonitor、过滤器和合并驱动", async () => {
    const root = initRepo(env, "project", { "README.md": "# hi\n", "m.c": "a\nb\nc\n" });
    const pwn = plantTraps(root);
    write(root, "a.txt", "hello\n");
    write(root, "b.dat", "data\n");
    const st = await gitStatus(env.git.repo(root));
    expect(st.map((e) => e.path).sort()).toEqual([".gitattributes", "a.txt", "b.dat"]);
    // 平台在项目目录里不会做检查点提交；这里借用检查点的 add+commit 流程验证加固
    const r = await checkpointCommit({
      git: env.git,
      path: root,
      agentId: "ag_1",
      turnId: "agt_1",
      turnOrdinal: 1,
      marker: "turn",
      artifacts: [],
      maxNewFileMB: 50,
      isPlatformWorktree: true,
    });
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    // 过滤器被换成空命令：提交进去的就是原文
    expect(rawGit(env, root, ["show", "HEAD:a.txt"])).toBe("hello\n");

    // 两个分支都改 m.c，制造需要合并驱动的冲突（场景也用加固过的 git 搭，checkout 同样不能触发陷阱）
    const repo = env.git.repo(root);
    const commitHere = (turnId: string) =>
      checkpointCommit({
        git: env.git,
        path: root,
        agentId: "ag_1",
        turnId,
        turnOrdinal: 1,
        marker: "turn",
        artifacts: [],
        maxNewFileMB: 50,
        isPlatformWorktree: true,
      });
    await repo.run(["checkout", "-q", "-b", "side"]);
    write(root, "m.c", "a\nSIDE\nc\n");
    await commitHere("agt_side");
    await repo.run(["checkout", "-q", "main"]);
    write(root, "m.c", "a\nMAIN\nc\n");
    await commitHere("agt_main");
    const mt = await mergeTree(env.git.repo(root), "main", "side");
    expect(mt.clean).toBe(false);
    expect(mt.conflictFiles).toEqual(["m.c"]);

    const wt = await createWorktree({
      git: env.git,
      projectRoot: root,
      worktreesDir: path.join(env.dir, "worktrees"),
      projectId: "prj_1",
      workspaceId: "ws_abcdef123456",
      workOrderId: null,
      shortName: null,
      baseRef: null,
      defaultBranch: "main",
    });
    expect(readFileSync(path.join(wt.path, "a.txt"), "utf8")).toBe("hello\n");

    // update-ref（目标分支没有签出）
    await repo.run(["checkout", "-q", "--detach"]);
    write(wt.path, "n.txt", "new\n");
    await checkpointCommit({
      git: env.git,
      path: wt.path,
      agentId: "ag_1",
      turnId: "agt_2",
      turnOrdinal: 2,
      marker: "turn",
      artifacts: [],
      maxNewFileMB: 50,
      isPlatformWorktree: true,
    });
    const prep = await prepareMerge({ git: env.git, projectRoot: root, source: wt.branch as string, target: "main", passedTrees: [] });
    expect(prep.conflicted).toBe(false);
    const applied = await applyMerge({
      git: env.git,
      projectRoot: root,
      target: "main",
      mergeCommit: prep.mergeCommit as string,
      oldTarget: prep.oldTarget as string,
      isWriteLockFree: true,
    });
    expect(applied.outcome).toBe("merged");

    expect(fired(pwn)).toEqual([]);
    // 对照：同样的合并用普通 git 会执行合并驱动
    expect(() => rawGit(env, root, ["merge-tree", "--write-tree", "main", "side"])).toThrow();
    expect(fired(pwn)).toContain("mergedriver");
  });

  it("不透传平台的 GIT_* 环境变量，身份缺省时用 OpenDots", async () => {
    const root = initRepo(env);
    const git = new Git({
      host: env.git.host,
      hooksDir: env.hooksDir,
      hostEnv: { ...env.hostEnv, GIT_DIR: "/nonexistent", GIT_AUTHOR_NAME: "Leak", GIT_COMMITTER_EMAIL: "leak@x" },
    });
    write(root, "x.txt", "x\n");
    const r = await checkpointCommit({
      git,
      path: root,
      agentId: "ag_1",
      turnId: "agt_1",
      turnOrdinal: 1,
      marker: "turn",
      artifacts: [],
      maxNewFileMB: 50,
      isPlatformWorktree: true,
    });
    expect(r.commit).toBeTruthy();
    expect(rawGit(env, root, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"]).trim()).toBe(
      "OpenDots <opendots@localhost>|OpenDots <opendots@localhost>",
    );
    const e = minimalGitEnv({ PATH: "/bin", HOME: "/h", GIT_DIR: "/x", SECRET_TOKEN: "s" }, "/a/b", path.posix, "linux");
    expect(Object.keys(e).filter((k) => k.startsWith("GIT_")).sort()).toEqual([
      "GIT_CEILING_DIRECTORIES",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_EDITOR",
      "GIT_OPTIONAL_LOCKS",
      "GIT_PAGER",
      "GIT_SEQUENCE_EDITOR",
      "GIT_TERMINAL_PROMPT",
    ]);
    expect(e.SECRET_TOKEN).toBeUndefined();
    expect(e.LC_ALL).toBe("C");
  });

  it("用户 git 配置里有身份时用用户的", async () => {
    const root = initRepo(env);
    write(env.home, ".gitconfig", "[user]\n\tname = Real User\n\temail = real@example.com\n");
    write(root, "x.txt", "x\n");
    await checkpointCommit({
      git: env.git,
      path: root,
      agentId: "ag_1",
      turnId: "agt_1",
      turnOrdinal: 1,
      marker: "turn",
      artifacts: [],
      maxNewFileMB: 50,
      isPlatformWorktree: true,
    });
    expect(rawGit(env, root, ["log", "-1", "--format=%an <%ae>"]).trim()).toBe("Real User <real@example.com>");
  });

  it("工作区坏了时不会往上找到别的仓库", async () => {
    const outer = initRepo(env, "outer");
    const inner = path.join(outer, "sub");
    mkdirSync(inner);
    await expect(env.git.repo(inner).head()).resolves.toBeNull();
    await expect(env.git.repo(inner).out(["rev-parse", "--show-toplevel"])).rejects.toBeInstanceOf(GitError);
  });

  it("allowFilters 只放行全局配置里定义的过滤器", () => {
    const entries = parseConfigZ("global\0filter.lfs.process\ngit-lfs filter-process\0local\0filter.evil.clean\nx\0global\0filter.mix.clean\ny\0local\0filter.mix.smudge\nz\0local\0merge.m.driver\nfalse\0");
    const keys = neutralizingConfig(entries, ["lfs", "mix", "evil"]).map(([k]) => k);
    expect(keys).not.toContain("filter.lfs.clean");
    expect(keys).toContain("filter.evil.process");
    expect(keys).toContain("filter.mix.required");
    expect(keys).toContain("merge.m.driver");
    expect(neutralizingConfig(entries, []).map(([k]) => k)).toContain("filter.lfs.process");
  });

  it("版本解析和 2.38 要求", async () => {
    expect(parseGitVersion("git version 2.45.1.windows.1")).toMatchObject({ major: 2, minor: 45, patch: 1 });
    expect(parseGitVersion("git version 2.39.3 (Apple Git-145)")).toMatchObject({ major: 2, minor: 39 });
    expect(parseGitVersion("nope")).toBeNull();
    await expect(env.git.requireGit238()).resolves.toMatchObject({ major: 2 });
    const old = new Git({
      host: env.git.host,
      hooksDir: env.hooksDir,
      exec: async () => ({ code: 0, stdout: "git version 2.37.9\n", stderr: "" }),
    });
    await expect(old.requireGit238()).rejects.toMatchObject({ kind: "version" });
  });

  it("空 hooks 目录确实是空的", () => {
    expect(existsSync(env.hooksDir)).toBe(true);
    expect(readdirSync(env.hooksDir)).toEqual([]);
  });
});
