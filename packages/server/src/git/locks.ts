// SPDX-License-Identifier: GPL-3.0-or-later
// 平台自己留下的 index.lock（6.7）：确认没有存活的平台 git 进程后才删。
import { existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";
import type { GitRepo } from "./git.ts";

export interface LockScan {
  /** 找到的锁文件（绝对路径）。 */
  found: string[];
  removed: string[];
}

/** 这个工作目录对应的 git 目录里的 index.lock。 */
export async function findIndexLock(repo: GitRepo): Promise<string | null> {
  const p = path.join(await repo.gitDir(), "index.lock");
  return existsSync(p) ? p : null;
}

/**
 * 重放 git 类动作之前调用。`platformGitAlive` 由调用方根据平台 git 容器里是否还有进程给出；
 * 为 true 时只报告、不删除。只该用在 OpenDots 建的 worktree 上：项目目录里的锁不自动处理（6.7）。
 */
export async function clearStaleIndexLock(repo: GitRepo, opts: { platformGitAlive: boolean }): Promise<LockScan> {
  const lock = await findIndexLock(repo);
  if (!lock) return { found: [], removed: [] };
  if (opts.platformGitAlive) return { found: [lock], removed: [] };
  await unlink(lock).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  return { found: [lock], removed: [lock] };
}
