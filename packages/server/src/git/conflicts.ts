// SPDX-License-Identifier: GPL-3.0-or-later
// 冲突预检（m1-spec 6.6）：`git merge-tree --write-tree --name-only`，只读，不碰任何工作目录。
import { createHash } from "node:crypto";
import type { EffectResultOf } from "@opendots/contracts";
import type { Git, GitRepo } from "./git.ts";
import { GitError } from "./git.ts";
import { splitZ } from "./status.ts";

export type ConflictCheckResult = EffectResultOf<"conflict_check.execute">;

export interface MergeTreeResult {
  clean: boolean;
  tree: string;
  conflictFiles: string[];
}

/** 两个提交的三方合并结果（退出码 1 表示有冲突）。 */
export async function mergeTree(repo: GitRepo, a: string, b: string): Promise<MergeTreeResult> {
  const r = await repo.run(["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", a, b], { allowCodes: [1] });
  const [tree, ...files] = splitZ(r.stdout);
  if (!tree) throw new GitError("failed", `merge-tree 没有输出：${r.stderr.trim()}`);
  return { clean: r.code === 0, tree, conflictFiles: [...new Set(files)].sort() };
}

/** 同一对分支、同样的冲突文件，指纹相同（不分先后）。 */
export function conflictFingerprint(branchA: string, branchB: string, files: readonly string[]): string {
  const pair = [branchA, branchB].sort();
  const h = createHash("sha256");
  h.update(JSON.stringify([pair, [...files].sort()]));
  return h.digest("hex");
}

export interface ConflictCheckInput {
  git: Git;
  projectRoot: string;
  /** 活动分支。 */
  branches: readonly string[];
  targetBranch: string;
}

/** 每对活动分支、以及每个活动分支和目标分支。解析不了的分支（比如已经删掉）跳过。 */
export async function conflictCheck(input: ConflictCheckInput): Promise<ConflictCheckResult> {
  const repo = input.git.repo(input.projectRoot);
  const names = [...new Set(input.branches)].filter((b) => b !== input.targetBranch).sort();
  const commits = new Map<string, string>();
  for (const b of [...names, input.targetBranch]) {
    const c = await repo.resolveBranch(b);
    if (c) commits.set(b, c);
  }
  const live = names.filter((b) => commits.has(b));
  const pairs: [string, string][] = [];
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) pairs.push([live[i] as string, live[j] as string]);
  }
  if (commits.has(input.targetBranch)) for (const b of live) pairs.push([b, input.targetBranch]);

  const conflicts: ConflictCheckResult["conflicts"] = [];
  for (const [a, b] of pairs) {
    const ca = commits.get(a) as string;
    const cb = commits.get(b) as string;
    if (ca === cb) continue;
    let r: MergeTreeResult;
    try {
      r = await mergeTree(repo, ca, cb);
    } catch (e) {
      // 没有共同历史的两个分支合不了，不算冲突
      if (e instanceof GitError && e.kind === "failed" && /unrelated histories/i.test(e.stderr)) continue;
      throw e;
    }
    if (r.clean) continue;
    conflicts.push({ branchA: a, branchB: b, files: r.conflictFiles, fingerprint: conflictFingerprint(a, b, r.conflictFiles) });
  }
  return { conflicts };
}
