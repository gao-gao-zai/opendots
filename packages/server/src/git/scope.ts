// SPDX-License-Identifier: GPL-3.0-or-later
// 改动范围检查（m1-spec 6.3，D-94、D-158）：只提醒，不阻止。
import type { EffectResultOf } from "@opendots/contracts";
import { matchAny } from "../workspace/glob.ts";
import { isArtifact } from "./checkpoint.ts";
import type { Git } from "./git.ts";
import { DIFF_SAFE } from "./git.ts";
import { gitStatus, splitZ, statusPaths } from "./status.ts";

export type ScopeCheckResult = EffectResultOf<"scope_check.execute">;

export interface ScopeCheckInput {
  git: Git;
  path: string;
  /** 这个 Agent 的起点提交（agent.start 时的 HEAD）；为空只看未提交的改动。 */
  startCommit: string | null;
  /** 声明的改动范围（glob）；为空表示没有声明。 */
  changeScope: readonly string[] | null;
  artifacts: readonly string[];
}

/** 这个 Agent 的全部改动：起点到 HEAD 的提交，加上工作区里未提交、未跟踪的文件，去掉检查产物。 */
export async function changedFiles(git: Git, wsPath: string, startCommit: string | null, artifacts: readonly string[]): Promise<string[]> {
  const repo = git.repo(wsPath);
  const files = new Set<string>();
  if (startCommit) {
    const out = await repo.out(["diff", ...DIFF_SAFE, "--name-only", "-z", "--no-renames", `${startCommit}..HEAD`, "--"]);
    for (const f of splitZ(out)) files.add(f);
  }
  for (const f of statusPaths(await gitStatus(repo))) files.add(f);
  return [...files].filter((f) => !isArtifact(artifacts, f)).sort();
}

export async function scopeCheck(input: ScopeCheckInput): Promise<ScopeCheckResult> {
  if (input.startCommit?.startsWith("-")) throw new Error(`起点提交无效：${input.startCommit}`);
  const changed = await changedFiles(input.git, input.path, input.startCommit, input.artifacts);
  const scope = input.changeScope ?? [];
  if (scope.length === 0) return { changed, outOfScope: [], declared: false };
  return { changed, outOfScope: changed.filter((f) => !matchAny(scope, f)), declared: true };
}
