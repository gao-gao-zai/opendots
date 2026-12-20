// SPDX-License-Identifier: GPL-3.0-or-later
// 合并（m1-spec 6.6，D-93、D-136、D-152）：先算出合并提交、不移动分支；检查通过后再移动目标分支。
import type { EffectResultOf } from "@opendots/contracts";
import { mergeTree } from "./conflicts.ts";
import type { Git, GitRepo } from "./git.ts";
import { GitError } from "./git.ts";
import { clearPlatformIndexLock, describeWorkTree, indexLockPathOf, stampOf } from "./locks.ts";
import { gitStatus } from "./status.ts";
import { checkedOutAt } from "./worktree.ts";

export type MergePrepareResult = EffectResultOf<"merge.prepare">;
export type MergeApplyResult = EffectResultOf<"merge.apply">;

export function mergeMessage(source: string, target: string): string {
  return `Merge ${source} into ${target} (OpenDots)\n`;
}

/** 目标分支被可写的 Agent 占着时 merge.apply 返回的 message 前缀（结果的 outcome 是 dirty）。 */
export const MERGE_TARGET_BUSY = "target_busy";
/** 目标目录里有残留的 index.lock 时的 message 前缀（快进到一半时崩溃，6.7；outcome 是 dirty）。 */
export const MERGE_TARGET_LOCKED = "target_locked";
/**
 * 目标在你的目录里，平台上次在那里快进时被中断（6.7）：留下了平台的锁文件，或者 HEAD 没变、工作目录却不干净。
 * 不自动处理；message 里附上差异，决策函数据此给你一条"项目目录里有平台留下的锁文件"的通知（outcome 是 dirty）。
 */
export const MERGE_PLATFORM_LOCK = "platform_lock";

interface ApprovedRefs {
  source: string;
  sourceCommit: string;
  targetCommit: string;
  authorize: () => void;
}

/** Reject every newly introduced managed checkpoint outside this approval,
 * whether the caller chose a branch alias or a descendant in another order. */
export async function verifyMergeSources(repo: GitRepo, source: string, target: string, checkpoints: readonly string[],
  prepared?: string | null, approval?: Pick<ApprovedRefs, "sourceCommit" | "targetCommit">) {
  const exact = async (name: string) => {
    const ref = "refs/heads/" + name;
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(name) || name.startsWith("refs/") ||
        await repo.test(["symbolic-ref", "-q", ref], { allowCodes: [128] }))
      throw new GitError("failed", "只允许合并本地分支");
    const oid = await repo.out(["show-ref", "--verify", "--hash", ref]);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new GitError("failed", "本地分支不存在");
    return oid;
  };
  const sourceId = await exact(source), targetId = await exact(target);
  if (approval && (sourceId !== approval.sourceCommit || targetId !== approval.targetCommit))
    throw new GitError("failed", "核对受管来源时分支已变化，请重新批准");
  for (const checkpoint of checkpoints) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(checkpoint)) throw new GitError("failed", "受管检查点未确认");
    if (await repo.test(["merge-base", "--is-ancestor", checkpoint, targetId])) continue;
    if (await repo.test(["merge-base", "--is-ancestor", checkpoint, sourceId]) ||
        (prepared && await repo.test(["merge-base", "--is-ancestor", checkpoint, prepared])))
      throw new GitError("failed", "来源包含本次批准范围之外的受管检查点，请先核对该任务");
  }
  return { sourceId, targetId };
}

export interface PrepareMergeInput {
  protectedCheckpoints?: readonly string[];
  approved?: ApprovedRefs;
  git: Git;
  projectRoot: string;
  source: string;
  target: string;
  /** 已经检查通过的提交的文件树（6.6 第 2 步）。 */
  passedTrees: readonly string[];
}

async function treeOf(repo: GitRepo, commit: string): Promise<string> {
  return repo.out(["rev-parse", "--verify", `${commit}^{tree}`]);
}

/**
 * 第 1 步：`git merge-tree --write-tree <目标> <分支>`；没有冲突时 `git commit-tree <树> -p <目标> -p <分支>`。
 * skipCheck：合并树等于某个检查通过的提交的树（passedTrees），或者等于目标分支现在的树。
 * 分支已经包含在目标里时不生成新提交：mergeCommit 就是目标当前的提交，apply 会直接返回 merged。
 */
export async function prepareMerge(input: PrepareMergeInput): Promise<MergePrepareResult> {
  const repo = input.git.repo(input.projectRoot);
  const exact = input.protectedCheckpoints && await verifyMergeSources(repo, input.source, input.target, input.protectedCheckpoints, null, input.approved);
  const oldTarget = exact?.targetId ?? await repo.resolveBranch(input.target);
  if (!oldTarget) throw new GitError("failed", `目标分支 ${input.target} 不存在`);
  const source = exact?.sourceId ?? await repo.resolveBranch(input.source);
  if (!source) throw new GitError("failed", `分支 ${input.source} 不存在`);
  const where = await checkedOutAt(repo, input.target);
  if (input.approved) {
    if (where || source !== input.approved.sourceCommit || oldTarget !== input.approved.targetCommit ||
        await repo.resolveCommit("refs/heads/" + input.source) !== source ||
        await repo.resolveCommit("refs/heads/" + input.target) !== oldTarget)
      throw new GitError("failed", "批准的分支已变化或目标分支已签出，请重新核对");
    input.approved.authorize();
  }

  if (await repo.test(["merge-base", "--is-ancestor", source, oldTarget])) {
    const tree = await treeOf(repo, oldTarget);
    return { conflicted: false, conflictFiles: [], mergeCommit: oldTarget, tree, oldTarget, skipCheck: true, checkedOutAt: where };
  }
  const r = await mergeTree(repo, oldTarget, source);
  if (!r.clean) {
    return { conflicted: true, conflictFiles: r.conflictFiles, mergeCommit: null, tree: null, oldTarget, skipCheck: false, checkedOutAt: where };
  }
  // 合并结果和目标分支现在的内容完全一样（比如改动已经以别的方式进了目标），检查不出新东西
  const targetTree = await treeOf(repo, oldTarget);
  const mergeCommit = await repo.out(["commit-tree", r.tree, "-p", oldTarget, "-p", source, "-F", "-"], {
    identity: true,
    input: mergeMessage(input.source, input.target),
  });
  return {
    conflicted: false,
    conflictFiles: [],
    mergeCommit,
    tree: r.tree,
    oldTarget,
    skipCheck: input.passedTrees.includes(r.tree) || r.tree === targetTree,
    checkedOutAt: where,
  };
}

export interface ApplyMergeInput {
  approved?: ApprovedRefs & { reconcileOnly: boolean };
  git: Git;
  projectRoot: string;
  target: string;
  mergeCommit: string;
  oldTarget: string;
  /** prepare 时记下的签出位置，只作参考：执行时重新查。 */
  checkedOutAt?: string | null;
  /** 目标分支签出所在的工作区，写锁是否空着（没有可写的 Agent 在里面干活）。由调用方按状态给出。 */
  isWriteLockFree: boolean;
  /**
   * 这个目录是不是 OpenDots 建的 worktree（只有那里才会删平台留下的锁，6.7）。
   * 不给就一律当作你的目录：从不删锁。
   */
  isPlatformDir?: (dir: string) => boolean | Promise<boolean>;
}

const result = (outcome: MergeApplyResult["outcome"], mergeCommit: string | null, message: string | null): MergeApplyResult => ({
  outcome,
  mergeCommit,
  message,
});

/**
 * 第 3 步。可重放（5.5）：目标分支已经包含合并提交就返回 merged。
 * - 没有签出：`git update-ref refs/heads/<目标> <合并提交> <旧值>`，旧值对不上返回 stale（回到第 1 步）；
 * - 签出在某个目录里：写锁空着、工作目录干净、HEAD 仍是旧值，再 `git merge --ff-only`；
 *   HEAD 变了返回 head_moved，不干净返回 dirty，被 Agent 占着返回 dirty（message 以 target_busy 开头）。
 */
export async function applyMerge(input: ApplyMergeInput): Promise<MergeApplyResult> {
  const repo = input.git.repo(input.projectRoot);
  const ref = `refs/heads/${input.target}`;
  const current = await repo.resolveCommit(ref);
  if (!current) throw new GitError("failed", `目标分支 ${input.target} 不存在`);
  if (input.approved) {
    const a = input.approved;
    if (current === input.mergeCommit) return result("merged", current, null);
    if (a.reconcileOnly) return result("dirty", null, "上次合并结果待核实，请检查 Git 历史。未重复写入");
    if (current !== a.targetCommit || input.oldTarget !== a.targetCommit || await checkedOutAt(repo, input.target))
      return result("stale", null, "目标已变化或已签出");
    // Both refs participate in one Git transaction. No revision expressions,
    // alternate ref namespaces, symbolic refs or writes into checked-out trees.
    const sourceRef = "refs/heads/" + a.source;
    if (![a.source, input.target].every(b => /^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(b)) ||
        ![a.sourceCommit, a.targetCommit, input.mergeCommit].every(s => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s)) ||
        await repo.out(["show", "-s", "--format=%P", input.mergeCommit]) !== a.targetCommit + " " + a.sourceCommit)
      return result("stale", null, "提交与批准的来源和目标不一致");
    a.authorize();
    const update = await repo.run(["update-ref", "--no-deref", "--stdin", "-m", "opendots approved merge"], {
      input: "verify " + sourceRef + " " + a.sourceCommit + "\nupdate " + ref + " " + input.mergeCommit + " " + a.targetCommit + "\n",
      allowCodes: [1, 128],
    });
    if (update.code === 0) return result("merged", input.mergeCommit, null);
    return result("stale", null, "提交已变化或分支无法锁定");
  }
  if (current === input.mergeCommit || (await repo.test(["merge-base", "--is-ancestor", input.mergeCommit, current]))) {
    return result("merged", input.mergeCommit, null);
  }
  const where = await checkedOutAt(repo, input.target);
  if (!where) {
    if (current !== input.oldTarget) return result("stale", null, `目标分支已经从 ${input.oldTarget} 变为 ${current}`);
    const r = await repo.run(["update-ref", "-m", `opendots merge ${input.mergeCommit}`, ref, input.mergeCommit, input.oldTarget], {
      allowCodes: [1, 128],
    });
    if (r.code === 0) return result("merged", input.mergeCommit, null);
    const now = await repo.resolveCommit(ref);
    if (now === input.mergeCommit) return result("merged", input.mergeCommit, null);
    if (now !== input.oldTarget) return result("stale", null, `目标分支已经从 ${input.oldTarget} 变为 ${now}`);
    throw new GitError("failed", `update-ref 失败：${r.stderr.trim()}`, [], r.code, r.stderr);
  }
  return fastForwardIn(input, where);
}

async function fastForwardIn(input: ApplyMergeInput, where: string): Promise<MergeApplyResult> {
  if (!input.isWriteLockFree) return result("dirty", null, `${MERGE_TARGET_BUSY}: 目标分支正在被 Agent 使用（${where}）`);
  const wt = input.git.repo(where);
  const owned = (await input.isPlatformDir?.(where)) ?? false;
  const tracker = input.git.locks;
  const host = input.git.host;
  // 服务器上读不了 `.git` 文件：git 目录由 git 自己找（锁在的时候 rev-parse 照样能跑）；
  // 服务器上平台的锁的证据在助手那里（6.3），本机的 tracker 没有记录，所以下面认不出"平台上次快进留下的"，一律按残留的锁报。
  const lockPath = host.worktree !== null ? host.pathApi.join(await wt.gitDir(), "index.lock") : await indexLockPathOf(host, where);
  if (lockPath && owned) await clearPlatformIndexLock(wt);
  const stamp = lockPath ? await stampOf(host.fs, lockPath) : null;
  if (lockPath && stamp) {
    if (!owned && tracker.owns(where, lockPath, stamp)) return platformLockResult(wt, where, `${where} 里有平台上次快进时留下的锁文件（${lockPath}）`);
    return result("dirty", null, `${MERGE_TARGET_LOCKED}: ${where} 里有残留的 index.lock，可能是上次快进到一半时中断，请先处理`);
  }
  const dirty = await gitStatus(wt, { untracked: "no" });
  const head = await wt.head();
  if (dirty.length > 0) {
    // 平台在这里快进时被中断过、HEAD 没变、工作目录却不干净：多半是快进到一半（6.7）。不自动处理。
    if (!owned && tracker.interrupted(where) && head === input.oldTarget) {
      return platformLockResult(wt, where, `${where} 的 HEAD 没变，工作目录却不干净，可能是平台上次快进到一半时中断`);
    }
    return result("dirty", null, `合并前请先处理工作目录（${where} 有 ${dirty.length} 处未提交的改动）`);
  }
  // 干净：上次中断的快进没有留下什么，不用再记着。
  tracker.clear(where);
  if (head !== input.oldTarget) return result("head_moved", null, `${where} 的 HEAD 已经从 ${input.oldTarget} 变为 ${head}`);
  const r = await wt.run(["merge", "--ff-only", "--no-stat", "--no-verify", "--no-edit", "--quiet", input.mergeCommit], {
    allowCodes: [1, 128],
  });
  const after = await wt.head();
  if (after === input.mergeCommit) return result("merged", input.mergeCommit, null);
  if (after !== input.oldTarget) return result("head_moved", null, `${where} 的 HEAD 已经变为 ${after}`);
  const stillDirty = await gitStatus(wt, { untracked: "no" });
  const reason = r.stderr.trim();
  if (stillDirty.length > 0 || /untracked|overwritten/i.test(reason)) {
    return result("dirty", null, `合并前请先处理工作目录（${where}）：${reason}`);
  }
  throw new GitError("failed", `快进失败：${reason}`, [], r.code, r.stderr);
}

/** 报告一次就不再记着：之后你处理没处理，都按普通的锁文件或未提交的改动对待。 */
async function platformLockResult(wt: GitRepo, where: string, what: string): Promise<MergeApplyResult> {
  wt.git.locks.clear(where);
  const diff = await describeWorkTree(wt);
  return result("dirty", null, `${MERGE_PLATFORM_LOCK}: ${what}。平台不会自动处理，请你检查后决定（比如删掉锁文件、还原或提交这些改动）。\n${diff}`);
}
