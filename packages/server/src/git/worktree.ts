// SPDX-License-Identifier: GPL-3.0-or-later
// worktree（m1-spec 6.1，D-132）：新建、核对是否完整（重放用，5.5）、删除，以及合并用的临时 worktree（6.6）。
// 里程碑 5（m5-spec 10.5 第 4 点）：数据目录搬家后的 worktree repair 和旧副本 `.git` 的改名（文件末尾）。
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { Git, GitRepo } from "./git.ts";
import { GitError } from "./git.ts";

export interface WorktreeEntry {
  path: string;
  head: string | null;
  /** 签出的分支（refs/heads/...）；分离 HEAD 时为 null。 */
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

/** 解析 `git worktree list --porcelain -z`。 */
export function parseWorktreeListZ(out: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const field of out.split("\0")) {
    if (field === "") {
      if (cur) entries.push(cur);
      cur = null;
      continue;
    }
    const sp = field.indexOf(" ");
    const key = sp < 0 ? field : field.slice(0, sp);
    const val = sp < 0 ? "" : field.slice(sp + 1);
    if (key === "worktree") {
      if (cur) entries.push(cur);
      cur = { path: val, head: null, branch: null, bare: false, detached: false, locked: false, prunable: false };
      continue;
    }
    if (!cur) continue;
    if (key === "HEAD") cur.head = val;
    else if (key === "branch") cur.branch = val;
    else if (key === "bare") cur.bare = true;
    else if (key === "detached") cur.detached = true;
    else if (key === "locked") cur.locked = true;
    else if (key === "prunable") cur.prunable = true;
  }
  if (cur) entries.push(cur);
  return entries;
}

export async function listWorktrees(repo: GitRepo): Promise<WorktreeEntry[]> {
  return parseWorktreeListZ(await repo.out(["worktree", "list", "--porcelain", "-z"]));
}

async function samePath(a: string, b: string): Promise<boolean> {
  const ra = await realpath(a).catch(() => path.resolve(a));
  const rb = await realpath(b).catch(() => path.resolve(b));
  return ra === rb;
}

async function findEntry(repo: GitRepo, wtPath: string): Promise<WorktreeEntry | null> {
  for (const e of await listWorktrees(repo)) if (await samePath(e.path, wtPath)) return e;
  return null;
}

/** 目标分支签出在哪个目录里（6.6 第 3 步）；没有签出为 null。 */
export async function checkedOutAt(repo: GitRepo, branch: string): Promise<string | null> {
  const ref = branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
  const e = (await listWorktrees(repo)).find((w) => !w.bare && w.branch === ref);
  return e ? e.path : null;
}

/** linked worktree 的 .git 文件指向的 git 目录；不是 linked worktree 时为 null。 */
async function linkedGitDir(wtPath: string): Promise<string | null> {
  const dotGit = path.join(wtPath, ".git");
  const st = await stat(dotGit).catch(() => null);
  if (!st?.isFile()) return null;
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"));
  return m?.[1] ? path.resolve(wtPath, m[1]) : null;
}

export interface WorktreeCheck {
  complete: boolean;
  reason: string | null;
  branch: string | null;
  head: string | null;
}

/** worktree 是否完整（5.5）：元数据在、互相指向、HEAD 能解析、没有锁文件。 */
export async function verifyWorktree(git: Git, projectRoot: string, wtPath: string): Promise<WorktreeCheck> {
  const bad = (reason: string, branch: string | null = null): WorktreeCheck => ({ complete: false, reason, branch, head: null });
  const root = git.repo(projectRoot);
  const entry = await findEntry(root, wtPath);
  const branch = entry?.branch ?? null;
  if (!existsSync(wtPath)) return bad("目录不存在", branch);
  if (!entry) return bad("没有登记为这个项目的 worktree");
  const gitDir = await linkedGitDir(wtPath);
  if (!gitDir) return bad(".git 文件缺失或无效", branch);
  for (const f of ["HEAD", "commondir", "gitdir"]) {
    if (!existsSync(path.join(gitDir, f))) return bad(`元数据缺少 ${f}`, branch);
  }
  const back = (await readFile(path.join(gitDir, "gitdir"), "utf8")).trim();
  if (!(await samePath(path.dirname(path.resolve(gitDir, back)), wtPath))) return bad("元数据没有指回这个目录", branch);
  // `locked` 是 git worktree add 过程中的锁（"initializing"），中途崩溃会留下
  for (const f of ["locked", "index.lock", "HEAD.lock"]) {
    if (existsSync(path.join(gitDir, f))) return bad(`有锁文件 ${f}`, branch);
  }
  if (!existsSync(path.join(gitDir, "index"))) return bad("没有索引（签出没完成）", branch);
  const head = await git.repo(wtPath).head();
  if (!head) return bad("HEAD 无法解析", branch);
  return { complete: true, reason: null, branch, head };
}

/** 删掉一个 worktree（目录和登记）。目录不在时只清理登记。分支保留。 */
export async function removeWorktree(git: Git, projectRoot: string, wtPath: string): Promise<void> {
  if (await samePath(projectRoot, wtPath)) throw new GitError("unsafe_repo", "不能删除项目根目录");
  const root = git.repo(projectRoot);
  const entry = await findEntry(root, wtPath);
  if (entry && existsSync(wtPath)) {
    const gitDir = await linkedGitDir(wtPath);
    if (gitDir) await unlink(path.join(gitDir, "locked")).catch(() => undefined);
    const r = await root.run(["worktree", "remove", "--force", "--force", wtPath], { allowCodes: [128] });
    if (r.code === 0) return;
  }
  if (entry) {
    // 目录已经不完整：登记里的锁要先去掉，prune 才会清理
    const gitDir = await linkedGitDir(wtPath);
    if (gitDir) await unlink(path.join(gitDir, "locked")).catch(() => undefined);
    await unlockAll(root, wtPath);
  }
  await rm(wtPath, { recursive: true, force: true });
  await root.run(["worktree", "prune"]);
}

/** `git worktree list` 指向这个路径的登记，去掉它们的 locked 文件。 */
async function unlockAll(root: GitRepo, wtPath: string): Promise<void> {
  const common = path.resolve(root.cwd, await root.out(["rev-parse", "--git-common-dir"]));
  const dir = path.join(common, "worktrees");
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const gd = path.join(dir, name, "gitdir");
    const back = await readFile(gd, "utf8").catch(() => null);
    if (back && (await samePath(path.dirname(path.resolve(dir, name, back.trim())), wtPath))) {
      await unlink(path.join(dir, name, "locked")).catch(() => undefined);
    }
  }
}

/** 短名转成分支名里能用的形式；空的返回 null。 */
export function sanitizeShortName(s: string | null | undefined): string | null {
  if (!s) return null;
  const out = s
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .replace(/\.lock$/i, "")
    .slice(0, 40)
    .replace(/[-.]+$/g, "");
  return out === "" ? null : out;
}

/** 默认分支名 `opendots/<任务单编号|adhoc>-<短名|工作区编号后 6 位>`（D-132）。 */
export function baseBranchName(workOrderId: string | null, shortName: string | null, workspaceId: string): string {
  const short = sanitizeShortName(shortName) ?? (sanitizeShortName(workspaceId.slice(-6)) ?? "ws");
  return `opendots/${workOrderId ?? "adhoc"}-${short}`;
}

export function worktreePathFor(worktreesDir: string, projectId: string, workspaceId: string): string {
  return path.join(worktreesDir, projectId, workspaceId);
}

export interface CreateWorktreeInput {
  git: Git;
  projectRoot: string;
  worktreesDir: string;
  projectId: string;
  workspaceId: string;
  workOrderId: string | null;
  shortName: string | null;
  /** 起点（分支或提交）；为空用项目默认分支（D-93）。 */
  baseRef: string | null;
  defaultBranch: string;
}

/** workspace.create_worktree 的结果。 */
export interface CreateWorktreeResult {
  path: string;
  branch: string | null;
  headCommit: string | null;
}

/**
 * 新开 worktree（6.1）。可重放（5.5）：路径已经是完整的 worktree 就直接返回；
 * 不完整就删掉重建，重建时沿用登记里的分支名。
 */
export async function createWorktree(input: CreateWorktreeInput): Promise<CreateWorktreeResult> {
  const { git, projectRoot } = input;
  const wtPath = worktreePathFor(input.worktreesDir, input.projectId, input.workspaceId);
  const root = git.repo(projectRoot);
  let reuseBranch: string | null = null;
  if (existsSync(wtPath) || (await findEntry(root, wtPath))) {
    const check = await verifyWorktree(git, projectRoot, wtPath);
    if (check.complete) return { path: wtPath, branch: shortBranch(check.branch), headCommit: check.head };
    reuseBranch = shortBranch(check.branch);
    await removeWorktree(git, projectRoot, wtPath);
  }
  await mkdir(path.dirname(wtPath), { recursive: true });
  const start = input.baseRef ?? input.defaultBranch;
  const startCommit = await root.resolveBranch(start);
  if (!startCommit) throw new GitError("failed", `起点 ${start} 不存在`);
  if (reuseBranch && (await root.resolveBranch(reuseBranch))) {
    await root.run(["worktree", "add", wtPath, reuseBranch]);
  } else {
    const branch = reuseBranch ?? (await pickBranchName(root, baseBranchName(input.workOrderId, input.shortName, input.workspaceId)));
    await root.run(["worktree", "add", "--no-track", "-b", branch, wtPath, startCommit]);
  }
  const check = await verifyWorktree(git, projectRoot, wtPath);
  if (!check.complete) throw new GitError("failed", `新建的 worktree 不完整：${check.reason}`);
  return { path: wtPath, branch: shortBranch(check.branch), headCommit: check.head };
}

function shortBranch(ref: string | null): string | null {
  return ref ? ref.replace(/^refs\/heads\//, "") : null;
}

/** 和已有分支重名时加 -2、-3……（6.1）。 */
export async function pickBranchName(root: GitRepo, base: string): Promise<string> {
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const valid = await root.test(["check-ref-format", "--branch", name], { allowCodes: [128] });
    if (!valid) throw new GitError("failed", `分支名无效：${name}`);
    if (!(await root.test(["show-ref", "--verify", "--quiet", `refs/heads/${name}`]))) return name;
  }
  throw new GitError("failed", `找不到可用的分支名：${base}`);
}

/**
 * 合并检查用的临时 worktree（6.6 第 2 步）：`git worktree add --detach <路径> <提交>`。
 * 可重放：已经是这个提交的完整 worktree 就直接用，否则删掉重建。
 */
export async function addDetachedWorktree(git: Git, projectRoot: string, wtPath: string, commit: string): Promise<string> {
  if (existsSync(wtPath) || (await findEntry(git.repo(projectRoot), wtPath))) {
    const check = await verifyWorktree(git, projectRoot, wtPath);
    if (check.complete && check.head === commit && check.branch === null) return wtPath;
    await removeWorktree(git, projectRoot, wtPath);
  }
  await mkdir(path.dirname(wtPath), { recursive: true });
  await git.repo(projectRoot).run(["worktree", "add", "--detach", wtPath, commit]);
  return wtPath;
}

// ---------- 数据目录搬家后（m5-spec 10.5 第 4 点） ----------

export interface WorktreeRepairResult {
  /** 新位置。 */
  path: string;
  ok: boolean;
  /** 没修好的原因（git 的输出或核对不过的理由）。 */
  message: string | null;
}

/**
 * 搬家后修 worktree：每个项目一次 `git -C <项目目录> worktree repair <新路径…>`（项目里 `.git/worktrees/<名字>/gitdir` 改指新位置，
 * 新位置的 `.git` 文件本来就指着项目里同一份记录）。修完逐个按 verifyWorktree 核对：元数据互相指着、HEAD 能解析才算修好。
 * 项目目录不在了的一律算没修好。可以重做：已经修好的再修一次结果一样。
 */
export async function repairWorktrees(git: Git, projectRoot: string, newPaths: readonly string[]): Promise<WorktreeRepairResult[]> {
  if (newPaths.length === 0) return [];
  if (!existsSync(projectRoot)) return newPaths.map((p) => ({ path: p, ok: false, message: `项目目录 ${projectRoot} 不在了` }));
  const present = newPaths.filter((p) => existsSync(p));
  let output = "";
  if (present.length > 0) {
    try {
      const r = await git.repo(projectRoot).run(["worktree", "repair", "--", ...present], { allowCodes: [1, 128] });
      output = `${r.stderr}${r.stdout}`.trim();
    } catch (e) {
      output = (e as Error).message;
    }
  }
  const out: WorktreeRepairResult[] = [];
  for (const p of newPaths) {
    if (!existsSync(p)) {
      out.push({ path: p, ok: false, message: `新位置 ${p} 不存在` });
      continue;
    }
    const check = await verifyWorktree(git, projectRoot, p).catch((e: unknown): WorktreeCheck => ({ complete: false, reason: (e as Error).message, branch: null, head: null }));
    out.push(check.complete ? { path: p, ok: true, message: null } : { path: p, ok: false, message: [check.reason, output].filter((x) => !!x).join("；") });
  }
  return out;
}

/** 旧 worktree 副本的 `.git` 文件改名后的名字（m5-spec 10.5 第 4 点）。 */
export function movedGitFileName(moveId: string): string {
  return `.git.moved-${moveId}`;
}

/**
 * 停用旧目录里的一个 worktree 副本：把它的 `.git` 文件改名成 `.git.moved-<moveId>`。旧副本的 `.git` 指向项目里同一个
 * `.git/worktrees/<名字>`，和新位置共用索引和 HEAD，在旧副本里跑 git 会改坏新位置；改名以后在里面跑 git 报"不是 git 仓库"。
 * 只动 linked worktree 的 `.git` 文件（是目录的不动）。返回改名后的文件；已经改过的（只剩改名后的那个）也返回它；
 * 没有 `.git` 文件的返回 null。
 */
export async function disableOldWorktreeCopy(oldPath: string, moveId: string): Promise<string | null> {
  const dotGit = path.join(oldPath, ".git");
  const moved = path.join(oldPath, movedGitFileName(moveId));
  const st = await stat(dotGit).catch(() => null);
  if (!st) return existsSync(moved) ? moved : null;
  if (!st.isFile()) return null;
  await rename(dotGit, moved);
  return moved;
}

/** 回到旧目录时（m5-spec 10.6）把 `.git.moved-<moveId>` 改回 `.git`。已经改回来的不动。 */
export async function restoreOldWorktreeCopy(movedFile: string): Promise<boolean> {
  const dir = path.dirname(movedFile);
  const dotGit = path.join(dir, ".git");
  if (!existsSync(movedFile) || existsSync(dotGit)) return false;
  await rename(movedFile, dotGit);
  return true;
}
