// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用：在临时目录里建真实的 git 仓库。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLocalHost } from "../host/local.ts";
import { Git } from "./git.ts";

export interface TestEnv {
  dir: string;
  /** 空的家目录：没有全局 git 配置，测试不受本机配置影响。 */
  home: string;
  hooksDir: string;
  hostEnv: Record<string, string>;
  git: Git;
  cleanup(): void;
}

export function makeTestEnv(prefix = "od-git-"): TestEnv {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const home = path.join(dir, "home");
  const hooksDir = path.join(dir, "empty-hooks");
  mkdirSync(home);
  mkdirSync(hooksDir);
  const hostEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home };
  return {
    dir,
    home,
    hooksDir,
    hostEnv,
    git: new Git({ host: createLocalHost({ env: hostEnv, tmpDir: dir, worktreesDir: dir, emptyHooksDir: hooksDir }) }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** 不加固的普通 git（只给测试搭场景用）。 */
export function rawGit(env: TestEnv, cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-c", "user.name=Tester", "-c", "user.email=tester@example.com", ...args], {
    cwd,
    env: { PATH: env.hostEnv.PATH, HOME: env.home, GIT_CONFIG_NOSYSTEM: "1", LANG: "C", LC_ALL: "C" },
    encoding: "utf8",
    input: input ?? "",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function write(root: string, rel: string, content: string): void {
  const p = path.join(root, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
}

/** 建一个有一次初始提交的仓库，默认分支 main。 */
export function initRepo(env: TestEnv, name = "project", files: Record<string, string> = { "README.md": "# hi\n" }): string {
  const root = path.join(env.dir, name);
  mkdirSync(root, { recursive: true });
  rawGit(env, root, ["init", "-q", "-b", "main"]);
  for (const [k, v] of Object.entries(files)) write(root, k, v);
  rawGit(env, root, ["add", "-A"]);
  rawGit(env, root, ["commit", "-q", "-m", "init"]);
  return root;
}

export function commitAll(env: TestEnv, cwd: string, message: string): string {
  rawGit(env, cwd, ["add", "-A"]);
  rawGit(env, cwd, ["commit", "-q", "-m", message]);
  return rawGit(env, cwd, ["rev-parse", "HEAD"]).trim();
}
