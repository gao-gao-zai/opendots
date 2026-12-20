// SPDX-License-Identifier: GPL-3.0-or-later
// worktree（m1-spec 6.1，D-132）：新建、核对是否完整（重放用，5.5）、删除，以及合并用的临时 worktree（6.6）。
// 里程碑 5（m5-spec 10.5 第 4 点）：数据目录搬家后的 worktree repair 和旧副本 `.git` 的改名（文件末尾，只在本机）。
// 里程碑 7（m7-spec 6.2）：文件操作走 git.host，路径用 host.pathApi。服务器上读不了文件，`.git` 指向哪由 git 自己找；
// 删目录交给助手的 `ws.removeWorktreeDir`（只许删 `clients/<实例编号>/worktrees/` 下面的、确实是这个项目的），
// 登记里的 locked 用 `git worktree unlock` 去掉（不在本机直接删服务器上的文件）。
import { existsSync } from "node:fs";
import { rename, stat } from "node:fs/promises";
import path from "node:path";
import { workspacePathKey } from "@opendots/core";
import type { Host } from "../host/api.ts";
import { isMachineUnavailableError } from "../remote/errors.ts";
import type { Git, GitRepo } from "./git.ts";
import { GitError } from "./git.ts";
import { parseWorktreeListZ, type WorktreeEntry } from "./worktree-list.ts";

export { parseWorktreeListZ, type WorktreeEntry };

export async function listWorktrees(repo: GitRepo): Promise<WorktreeEntry[]> {
  // Git for Windows emits forward slashes; compare native paths using this host.
  return parseWorktreeListZ(await repo.out(["worktree", "list", "--porcelain", "-z"]))
    .map((entry) => ({ ...entry, path: repo.git.host.pathApi.normalize(entry.path) }));
}

/** 在不在（跟随符号链接，和 existsSync 一样）。服务器连不上时抛 MachineUnavailableError，不当成不在。 */
async function exists(host: Host, p: string): Promise<boolean> {
  const [st] = await host.fs.statBatch([p], { follow: true });
  return st !== null && st !== undefined;
}

/** realpath；不存在的照 pathApi.resolve。服务器连不上照样抛。 */
async function real(host: Host, p: string): Promise<string> {
  return host.fs.realpath(p).catch((e: unknown) => {
    if (isMachineUnavailableError(e)) throw e;
    return host.pathApi.resolve(p);
  });
}

async function samePath(host: Host, a: string, b: string): Promise<boolean> {
  return (await real(host, a)) === (await real(host, b));
}

async function findEntry(repo: GitRepo, wtPath: string): Promise<WorktreeEntry | null> {
  const host = repo.git.host;
  const entries = await listWorktrees(repo);
  const exact = entries.find((e) => e.path === wtPath);
  if (exact) return exact;
  const me = await real(host, wtPath);
  for (const e of entries) if ((await real(host, e.path)) === me) return e;
  return null;
}

/** 目标分支签出在哪个目录里（6.6 第 3 步）；没有签出为 null。 */
export async function checkedOutAt(repo: GitRepo, branch: string): Promise<string | null> {
  const ref = branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
  const e = (await listWorktrees(repo)).find((w) => !w.bare && w.branch === ref);
  return e ? e.path : null;
}

/** An existing_dir may already be a linked worktree, or a user may have
 * switched branches since registration. Check all live checkouts, including
 * duplicate checkouts created with Git's --force. */
export async function verifyOrderCheckouts(repo: GitRepo, branches: readonly string[], excludedPaths: readonly string[]): Promise<void> {
  if (!excludedPaths.length) return;
  const refs = new Set(branches.map(name => "refs/heads/" + name.toLowerCase()));
  const entries = (await listWorktrees(repo)).filter(e => !e.bare && e.branch && refs.has(e.branch.toLowerCase()));
  if (!entries.length) return;
  const host = repo.git.host;
  const key = (p: string) => workspacePathKey(p, host.machineId) ?? host.pathApi.normalize(p);
  const canonical = async (p: string) => {
    try { return key(await host.fs.realpath(p)); }
    catch (err) {
      if (isMachineUnavailableError(err)) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return key(p);
      throw new GitError("failed", "无法核对分支签出目录的任务归属");
    }
  };
  const paths = new Set<string>();
  for (const e of entries) {
    paths.add(key(e.path));
    paths.add(await canonical(e.path));
  }
  for (const p of excludedPaths) {
    if (paths.has(key(p)) || paths.has(await canonical(p)))
      throw new GitError("failed", "分支签出目录与当前任务单不匹配");
  }
}

/**
 * linked worktree 的 .git 文件指向的 git 目录；不是 linked worktree 时为 null。
 * 本机读 `.git` 文件；服务器上读不了文件，让 git 按 `.git` 文件找（`rev-parse --absolute-git-dir`，不往上找仓库）。
 */
async function linkedGitDir(git: Git, wtPath: string): Promise<string | null> {
  const host = git.host;
  const P = host.pathApi;
  const dotGit = P.join(wtPath, ".git");
  const [st] = await host.fs.statBatch([dotGit], { follow: true });
  if (st?.type !== "file") return null;
  if (host.worktree === null) {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec((await host.fs.readSmallFile(dotGit, 64 * 1024)) ?? "");
    return m?.[1] ? P.resolve(wtPath, m[1]) : null;
  }
  try {
    const r = await git.repo(wtPath).run(["rev-parse", "--absolute-git-dir"], { allowCodes: [128] });
    return r.code === 0 && r.stdout.trim() ? P.resolve(wtPath, r.stdout.trim()) : null;
  } catch (e) {
    if (isMachineUnavailableError(e) || (e instanceof GitError && e.kind === "timeout")) throw e;
    return null;
  }
}

/**
 * git 目录里的 `gitdir` 指回这个 worktree。本机读那个文件；服务器上读不了，改成核对 git 目录就在项目的
 * `<common>/worktrees/` 下面（调用方已经核对过项目的 `git worktree list` 里有这个路径，登记的路径就是按 `gitdir` 算的）。
 */
async function pointsBack(git: Git, gitDir: string, wtPath: string, projectRoot: string): Promise<boolean> {
  const host = git.host;
  const P = host.pathApi;
  if (host.worktree === null) {
    const back = ((await host.fs.readSmallFile(P.join(gitDir, "gitdir"), 64 * 1024)) ?? "").trim();
    return back !== "" && (await samePath(host, P.dirname(P.resolve(gitDir, back)), wtPath));
  }
  const common = P.resolve(projectRoot, await git.repo(projectRoot).out(["rev-parse", "--git-common-dir"]));
  return (await real(host, P.dirname(gitDir))) === P.join(await real(host, common), "worktrees");
}

export interface WorktreeCheck {
  complete: boolean;
  reason: string | null;
  branch: string | null;
  head: string | null;
}

/** worktree 是否完整（5.5）：元数据在、互相指向、HEAD 能解析、没有锁文件。 */
export async function verifyWorktree(git: Git, projectRoot: string, wtPath: string): Promise<WorktreeCheck> {
  const host = git.host;
  const P = host.pathApi;
  const bad = (reason: string, branch: string | null = null): WorktreeCheck => ({ complete: false, reason, branch, head: null });
  const root = git.repo(projectRoot);
  const entry = await findEntry(root, wtPath);
  const branch = entry?.branch ?? null;
  if (!(await exists(host, wtPath))) return bad("目录不存在", branch);
  if (!entry) return bad("没有登记为这个项目的 worktree");
  const gitDir = await linkedGitDir(git, wtPath);
  if (!gitDir) return bad(".git 文件缺失或无效", branch);
  // 一批看完（服务器上一次往返）
  const names = ["HEAD", "commondir", "gitdir", "locked", "index.lock", "HEAD.lock", "index"] as const;
  const stats = await host.fs.statBatch(
    names.map((f) => P.join(gitDir, f)),
    { follow: true },
  );
  const has = (f: (typeof names)[number]) => (stats[names.indexOf(f)] ?? null) !== null;
  for (const f of ["HEAD", "commondir", "gitdir"] as const) {
    if (!has(f)) return bad(`元数据缺少 ${f}`, branch);
  }
  if (!(await pointsBack(git, gitDir, wtPath, projectRoot))) return bad("元数据没有指回这个目录", branch);
  // `locked` 是 git worktree add 过程中的锁（"initializing"），中途崩溃会留下
  for (const f of ["locked", "index.lock", "HEAD.lock"] as const) {
    if (has(f)) return bad(`有锁文件 ${f}`, branch);
  }
  if (!has("index")) return bad("没有索引（签出没完成）", branch);
  const head = await git.repo(wtPath).head();
  if (!head) return bad("HEAD 无法解析", branch);
  return { complete: true, reason: null, branch, head };
}

/** 去掉这个 worktree 登记里的 locked：本机删 git 目录里的 locked 文件；服务器上用 `git worktree unlock`（不在本机删服务器上的文件）。 */
async function unlockEntry(git: Git, root: GitRepo, wtPath: string): Promise<void> {
  if (git.host.worktree !== null) {
    await root.run(["worktree", "unlock", wtPath], { allowCodes: [128] });
    return;
  }
  const gitDir = await linkedGitDir(git, wtPath);
  if (gitDir) await git.host.fs.unlink(git.host.pathApi.join(gitDir, "locked")).catch(() => undefined);
}

/** 删掉 worktree 目录：本机直接删；服务器上交给助手（只许 worktrees 下面的、确实是这个项目的，6.2）。 */
async function removeDir(git: Git, projectRoot: string, wtPath: string): Promise<void> {
  const ops = git.host.worktree;
  if (ops !== null) await ops.removeWorktreeDir({ binary: git.binary, projectRoot, path: wtPath });
  else await git.host.fs.removeManaged(wtPath);
}

/** 删掉一个 worktree（目录和登记）。目录不在时只清理登记。分支保留。 */
export async function removeWorktree(git: Git, projectRoot: string, wtPath: string): Promise<void> {
  const host = git.host;
  if (await samePath(host, projectRoot, wtPath)) throw new GitError("unsafe_repo", "不能删除项目根目录");
  const root = git.repo(projectRoot);
  const entry = await findEntry(root, wtPath);
  if (entry && (await exists(host, wtPath))) {
    await unlockEntry(git, root, wtPath);
    const r = await root.run(["worktree", "remove", "--force", "--force", wtPath], { allowCodes: [128] });
    if (r.code === 0) return;
  }
  if (entry) {
    // 目录已经不完整：登记里的锁要先去掉，prune 才会清理
    await unlockEntry(git, root, wtPath);
    if (host.worktree === null) await unlockAll(host, root, wtPath);
  }
  await removeDir(git, projectRoot, wtPath);
  await root.run(["worktree", "prune"]);
}

/** `git worktree list` 指向这个路径的登记，去掉它们的 locked 文件（只在本机）。 */
async function unlockAll(host: Host, root: GitRepo, wtPath: string): Promise<void> {
  const P = host.pathApi;
  const common = P.resolve(root.cwd, await root.out(["rev-parse", "--git-common-dir"]));
  const dir = P.join(common, "worktrees");
  for (const { name } of await host.fs.list(dir)) {
    const back = await host.fs.readSmallFile(P.join(dir, name, "gitdir"), 64 * 1024).catch(() => null);
    if (back && (await samePath(host, P.dirname(P.resolve(dir, name, back.trim())), wtPath))) {
      await host.fs.unlink(P.join(dir, name, "locked")).catch(() => undefined);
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

/** OpenDots 建的 worktree 放在 `<worktreesDir>/<项目编号>/<工作区编号>`（D-132；服务器上 worktreesDir 是 `clients/<实例编号>/worktrees`，路径按 posix，6.2）。 */
export function worktreePathFor(worktreesDir: string, projectId: string, workspaceId: string, pathApi: Host["pathApi"] = path): string {
  return pathApi.join(worktreesDir, projectId, workspaceId);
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
  /** The core checked ownership by local branch name. Do not resolve another ref. */
  exactBase?: boolean;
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
  const host = git.host;
  const wtPath = worktreePathFor(input.worktreesDir, input.projectId, input.workspaceId, host.pathApi);
  const root = git.repo(projectRoot);
  let reuseBranch: string | null = null;
  if ((await exists(host, wtPath)) || (await findEntry(root, wtPath))) {
    const check = await verifyWorktree(git, projectRoot, wtPath);
    if (check.complete) return { path: wtPath, branch: shortBranch(check.branch), headCommit: check.head };
    reuseBranch = shortBranch(check.branch);
    await removeWorktree(git, projectRoot, wtPath);
  }
  await host.fs.mkdirp(host.pathApi.dirname(wtPath));
  const start = input.baseRef ?? input.defaultBranch;
  const startCommit = input.exactBase ? await root.exactLocalBranch(start) : await root.resolveBranch(start);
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
  if ((await exists(git.host, wtPath)) || (await findEntry(git.repo(projectRoot), wtPath))) {
    const check = await verifyWorktree(git, projectRoot, wtPath);
    if (check.complete && check.head === commit && check.branch === null) return wtPath;
    await removeWorktree(git, projectRoot, wtPath);
  }
  await git.host.fs.mkdirp(git.host.pathApi.dirname(wtPath));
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
  // 搬数据目录只动本机的（服务器上的 worktree 不在数据目录里，path-rewrite 跳过远端，m7-spec 12.5）
  if (git.host.kind !== "local") throw new GitError("failed", "只修本机的 worktree");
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
