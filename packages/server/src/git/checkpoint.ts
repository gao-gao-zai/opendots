// SPDX-License-Identifier: GPL-3.0-or-later
// 检查点提交（m1-spec 6.2，D-136、D-153、D-158）：平台在沙箱外 `git add -A` 加 `git commit`。
// 不提交检查产物和超过大小上限的新文件（只排除这些文件本身）。可重放（5.5）：HEAD 已经带着对应的那一行就不再提交。
// 文件的样子经 git.host.fs 看（m7-spec 6.1）：一批新文件一次 statBatch，服务器上一次往返。
import type { EffectResultOf } from "@opendots/contracts";
import type { HostFs, HostStat } from "../host/api.ts";
import type { Git, GitRepo } from "./git.ts";
import { DIFF_SAFE } from "./git.ts";
import { clearPlatformIndexLock } from "./locks.ts";
import { gitStatus, splitZ } from "./status.ts";

export type CheckpointMarker = "turn" | "stop";
export type CheckpointResult = EffectResultOf<"checkpoint.commit">;

export interface CheckpointInput {
  git: Git;
  /** 工作区目录。 */
  path: string;
  agentId: string;
  turnId: string;
  turnOrdinal: number;
  marker: CheckpointMarker;
  /** 进程退出前返回的原轮次提交，必须等停止检查点实际检查工作区后才能采信。 */
  pendingTurnCommit?: string;
  /** 工作区快照里的检查产物（相对路径；以 `/` 结尾的表示目录）。 */
  artifacts: readonly string[];
  maxNewFileMB: number;
  /** 是 OpenDots 建的 worktree。直接在项目目录（或已有目录）里干活的不自动提交（6.2）。 */
  isPlatformWorktree: boolean;
  signal?: AbortSignal;
}

export function trailerLine(marker: CheckpointMarker, turnId: string): string {
  return `${marker === "turn" ? "OpenDots-Turn" : "OpenDots-Stop"}: ${turnId}`;
}

export function checkpointMessage(agentId: string, turnOrdinal: number, marker: CheckpointMarker, turnId: string): string {
  return `opendots checkpoint: ${agentId} turn ${turnOrdinal}\n\n${trailerLine(marker, turnId)}\n`;
}

/** HEAD 的提交信息里是否已经有这一行。 */
export async function headHasTrailer(repo: GitRepo, marker: CheckpointMarker, turnId: string): Promise<boolean> {
  const msg = await repo.out(["log", "-1", "--format=%B", "HEAD"]);
  const want = trailerLine(marker, turnId);
  return msg.split(/\r?\n/).some((l) => l.trim() === want);
}

/** 路径是否属于某个检查产物（文件本身，或者产物目录下面）。 */
export function isArtifact(artifacts: readonly string[], rel: string): boolean {
  return artifacts.some((a) => {
    const d = a.replace(/\/+$/, "");
    return rel === d || rel.startsWith(`${d}/`);
  });
}

const literal = (p: string) => `:(literal)${p}`;
const excluded = (p: string) => `:(exclude,literal)${p}`;

/** 一批最多这么多（助手的 fs.statBatch 一批的上限）。 */
const STAT_BATCH = 4096;

async function statInBatches(fs: HostFs, paths: readonly string[]): Promise<(HostStat | null)[]> {
  const out: (HostStat | null)[] = [];
  for (let i = 0; i < paths.length; i += STAT_BATCH) out.push(...(await fs.statBatch(paths.slice(i, i + STAT_BATCH))));
  return out;
}

export async function checkpointCommit(input: CheckpointInput): Promise<CheckpointResult> {
  const repo = input.git.repo(input.path);
  const sig = input.signal ? { signal: input.signal } : {};
  const empty = { excludedLarge: [] as string[], excludedArtifacts: [] as string[] };
  if (!input.isPlatformWorktree) {
    const head = await repo.head().catch(() => null);
    return { commit: null, skipped: "not_platform_worktree", head, ...empty };
  }
  await repo.assertToplevel();
  const head = await repo.head();
  if (head && (await headHasTrailer(repo, input.marker, input.turnId))) {
    return { commit: null, skipped: "already_committed", head, ...empty };
  }

  // 重放之前：平台上次被结束的 git 留下的 index.lock 先删掉（6.7）；不是平台的锁不碰，下面的 git add 会照常报错。
  await clearPlatformIndexLock(repo);
  const entries = await gitStatus(repo);
  const limit = input.maxNewFileMB * 1024 * 1024;
  const excludedArtifacts: string[] = [];
  const excludedLarge: string[] = [];
  const fresh: string[] = [];
  for (const e of entries) {
    if (isArtifact(input.artifacts, e.path)) {
      excludedArtifacts.push(e.path);
      continue;
    }
    const isNew = e.x === "?" || e.x === "A";
    if (!isNew || e.path.endsWith("/")) continue;
    fresh.push(e.path);
  }
  const host = input.git.host;
  const stats = await statInBatches(
    host.fs,
    fresh.map((rel) => host.pathApi.join(input.path, rel)),
  );
  fresh.forEach((rel, i) => {
    const st = stats[i];
    if (st?.type === "file" && st.size > limit) excludedLarge.push(rel);
  });
  const exclude = [...excludedArtifacts, ...excludedLarge];

  if (exclude.length === 0) {
    await repo.run(["add", "-A"], sig);
  } else {
    const spec = [".", ...exclude.map(excluded)].join("\0");
    await repo.run(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { ...sig, input: spec });
  }
  // 以前就在暂存区里的排除文件，从暂存区拿掉（工作目录里的文件保留）
  if (head && exclude.length > 0) {
    const stagedNew = splitZ(await repo.out(["diff", ...DIFF_SAFE, "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=A", "HEAD"]));
    const drop = stagedNew.filter((p) => exclude.includes(p) || isArtifact(input.artifacts, p));
    if (drop.length > 0) {
      await repo.run(["rm", "--cached", "--quiet", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        ...sig,
        input: drop.map(literal).join("\0"),
      });
    }
  }

  const hasStaged = head
    ? !(await repo.test(["diff", ...DIFF_SAFE, "--cached", "--quiet", "HEAD"], sig))
    : splitZ(await repo.out(["ls-files", "-z"])).length > 0;
  if (!hasStaged) {
    if (input.marker === "stop" && head && head === input.pendingTurnCommit &&
        !excludedLarge.length && !excludedArtifacts.length &&
        await headHasTrailer(repo, "turn", input.turnId) && await repo.head() === head) {
      return { commit: null, skipped: "already_committed", head, ...empty };
    }
    return { commit: null, skipped: "no_changes", head, excludedLarge, excludedArtifacts };
  }
  await repo.run(["commit", "--quiet", "--no-verify", "--no-edit", "--cleanup=strip", "-F", "-"], {
    ...sig,
    identity: true,
    input: checkpointMessage(input.agentId, input.turnOrdinal, input.marker, input.turnId),
  });
  const commit = await repo.head();
  return { commit, skipped: null, head: commit, excludedLarge, excludedArtifacts };
}
