// SPDX-License-Identifier: GPL-3.0-or-later
// DotRuntime 和 HTTP 层要用的几个工作区读取（6.5、D-107），以及登记项目前的探测。
// 里程碑 7（m7-spec 3.2、第 7 节）：按 machineOf(ws) 分派。本机照旧；服务器上的经助手的 ws.read、ws.docDiff、ws.probeProject，
// 回来先过 zod（RpcClient），这里再按本机的规则复查一遍：文档范围（D-99、D-107）、大小、编码（7.3）。
// 找不到项目、机器记录不在，都抛错，绝不回落本机。
import type { Agent, DotToolParams, Workspace } from "@opendots/contracts";
import type { WsReadResult } from "@opendots/remote-helper/protocol";
import { GitError, parseGitVersion, type Git } from "../git/index.ts";
import { isMachineUnavailableError } from "../remote/errors.ts";
import { installHint, REMOTE_REQUIREMENTS } from "../remote/install-hints.ts";
import type { DocDiffPage } from "../dot/deps.ts";
import type { RemoteWorkspaceIo } from "../remote/ws-read.ts";
import type { ReadStore } from "../types.ts";
import { isDocPath } from "../workspace/docs.ts";
import { normalizeRel } from "../workspace/glob.ts";
import { DEFAULT_READ_LIMITS, docDiff, workspaceRead, type ReadResult } from "../workspace/read.ts";

function textOrThrow(r: ReadResult): string {
  if (r.kind === "error") throw new Error(r.message);
  return r.truncated ? `${r.text}\n\n（内容太长，已截断）` : r.text;
}

function docRulesOf(store: ReadStore, ws: Workspace): string[] {
  return store.get("projects", ws.projectId)?.docRules ?? [];
}

/**
 * 工作区在哪台机器上（m7-spec 3.2 的 machineOf）：工作区 → 项目 → machineId，null 是本机。
 * 项目找不到、远端项目的机器记录不在，都抛错，绝不回落本机。
 */
export function machineOfWorkspace(store: Pick<ReadStore, "get">, ws: Pick<Workspace, "id" | "projectId">): string | null {
  const project = store.get("projects", ws.projectId);
  if (!project) throw new Error(`工作区 ${ws.id} 的项目 ${ws.projectId} 不在了`);
  const machineId = project.machineId ?? null;
  if (machineId !== null && !store.get("machines", machineId)) throw new Error(`工作区 ${ws.id} 所在的服务器 ${machineId} 已经不在了`);
  return machineId;
}

export interface WorkspaceIoDeps {
  /** 本机的 Git。 */
  git: Git;
  store: ReadStore;
  /** 服务器上的读取（S/remote/registry.ts 的 workspaceIo）。没给时服务器上的工作区一律拒绝。 */
  remote?: (machineId: string) => RemoteWorkspaceIo;
}

function remoteOf(deps: WorkspaceIoDeps, machineId: string): RemoteWorkspaceIo {
  if (!deps.remote) throw new Error(`服务器 ${machineId} 上的工作区读不了：连接管理没接上`);
  return deps.remote(machineId);
}

/** 读文档的操作：本机要按助手回的解析后路径再判一遍文档规则。 */
const DOC_OPS: ReadonlySet<string> = new Set(["doc_toc", "doc_section", "doc_diff"]);
/** 一次回复的上限（7.2：≤ 1 MiB）。 */
const MAX_REPLY_BYTES = 1024 * 1024;
const utf8 = new TextEncoder();

/** 助手回的相对路径：不能是绝对路径、不能有 `..`、`.git`。 */
function badRel(p: string): boolean {
  const r = normalizeRel(p.replace(/\\/g, "/"));
  if (r === "" || r.startsWith("/") || /^[A-Za-z]:/.test(r)) return true;
  const segs = r.split("/");
  return segs.includes("..") || segs.some((s) => s.toLowerCase() === ".git");
}

/**
 * 服务器上读回来的结果按本机的规则复查（7.3）。op 是 workspace_read 的 op 或 doc_diff；offset 是 doc_diff 这一页的起点。
 * 不合格的不给 Dot 看，换成一句错误（服务器上的文件和本机文件一样当不可信）。
 */
export function recheckRemoteRead(
  r: WsReadResult,
  ctx: { op: string; requestedPath: string | undefined; docRules: readonly string[]; offset: number | null; machineName: string },
): ReadResult {
  if (r.kind === "error") return { kind: "error", code: r.code, message: r.message };
  const bad = (why: string): ReadResult => ({ kind: "error", code: "bad_request", message: `服务器 ${ctx.machineName} 回的内容不对（${why}），不给你看` });
  if (!r.text.isWellFormed()) return bad("编码不对");
  if (utf8.encode(r.text).length > MAX_REPLY_BYTES) return bad("超过 1 MiB");
  if (DOC_OPS.has(ctx.op)) {
    // 请求的路径和解析后的路径都要是文档（D-99、D-107）
    if (r.docPath === null || badRel(r.docPath)) return bad("没有给出读的是哪个文档");
    const requested = normalizeRel((ctx.requestedPath ?? "").replace(/\\/g, "/"));
    if (!isDocPath(requested, ctx.docRules) || !isDocPath(normalizeRel(r.docPath), ctx.docRules)) {
      return { kind: "error", code: "not_doc", message: `${requested} 不是文档，Dot 不读源码` };
    }
  }
  if (ctx.op === "doc_diff") {
    if ([...r.text].length > DEFAULT_READ_LIMITS.diffChars) return bad("一页太长");
    if (r.nextOffset !== null && (ctx.offset === null || r.nextOffset <= ctx.offset)) return bad("下一页的偏移不对");
  } else if (r.nextOffset !== null) {
    return bad("不该有下一页");
  }
  return { kind: "ok", text: r.text, truncated: r.truncated, nextOffset: r.nextOffset, ...(r.docPath !== null ? { docPath: r.docPath } : {}) };
}

export function workspaceReadFor(deps: WorkspaceIoDeps) {
  return async (ws: Workspace, params: DotToolParams<"specialist", "workspace_read">): Promise<string> => {
    const { workspaceId: _id, ...rest } = params;
    const docRules = docRulesOf(deps.store, ws);
    const machineId = machineOfWorkspace(deps.store, ws);
    if (machineId === null) {
      const r = await workspaceRead({ git: deps.git, workspacePath: ws.path, docRules, params: rest });
      return textOrThrow(r);
    }
    const io = remoteOf(deps, machineId);
    const wire = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as typeof rest;
    const r = await io.read(ws.path, docRules, wire);
    return textOrThrow(recheckRemoteRead(r, { op: rest.op, requestedPath: rest.path, docRules, offset: null, machineName: io.machineName }));
  };
}

export function docDiffFor(deps: WorkspaceIoDeps) {
  /** offset 是码点偏移（上一页的 nextOffset）；分页由 agent_read 的 cursor 接上（m7-spec 7.6）。 */
  return async (agent: Agent, path: string, offset: number): Promise<DocDiffPage> => {
    if (agent.executionKind === "host" || !agent.workspaceId) throw new Error("电脑任务不适用项目文档 diff");
    const ws = deps.store.get("workspaces", agent.workspaceId);
    if (!ws) throw new Error("工作区不存在");
    if (!agent.startCommit) throw new Error("这个 Agent 还没有起点提交，看不了 diff");
    const docRules = docRulesOf(deps.store, ws);
    const machineId = machineOfWorkspace(deps.store, ws);
    let r: ReadResult;
    if (machineId === null) {
      r = await docDiff({ git: deps.git, workspacePath: ws.path, startCommit: agent.startCommit, path, docRules, offset });
    } else {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset 必须是不小于 0 的整数");
      const io = remoteOf(deps, machineId);
      const wire = await io.docDiff({ workspacePath: ws.path, startCommit: agent.startCommit, path, docRules, offset });
      r = recheckRemoteRead(wire, { op: "doc_diff", requestedPath: path, docRules, offset, machineName: io.machineName });
    }
    if (r.kind === "error") throw new Error(r.message);
    return { text: r.text, nextOffset: r.nextOffset };
  };
}

export interface ProjectProbe {
  isGitRepo: boolean;
  defaultBranch: string;
  /** 服务器上的：助手 realpath 以后的路径，登记时用它（12.5 按 (machineId, rootPath) 判重）。本机的不给。 */
  rootPath?: string;
  /** 不能登记的原因（服务器连不上、目录不存在、git 太旧……）；能登记为 undefined。 */
  problem?: string;
}

/** 登记项目前探测目录：是不是 git 仓库、默认分支（当前签出的分支）。 */
export async function probeProjectDir(git: Git, rootPath: string): Promise<{ isGitRepo: boolean; defaultBranch: string }> {
  const repo = git.repo(rootPath);
  try {
    const top = await repo.out(["rev-parse", "--show-toplevel"]);
    if (!top) return { isGitRepo: false, defaultBranch: "main" };
  } catch (e) {
    if (e instanceof GitError) return { isGitRepo: false, defaultBranch: "main" };
    throw e;
  }
  try {
    const b = await repo.out(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return { isGitRepo: true, defaultBranch: b || "main" };
  } catch {
    return { isGitRepo: true, defaultBranch: "main" };
  }
}

/** 服务器上的 git 够不够新（第 20 节第 5 题：要 2.38 以上，merge-tree --write-tree）。 */
function gitTooOld(raw: string | null): { ok: true } | { ok: false; shown: string } {
  const v = raw === null ? null : parseGitVersion(raw);
  if (v === null) return { ok: false, shown: "版本未知" };
  if (v.major > 2 || (v.major === 2 && v.minor >= 38)) return { ok: true };
  return { ok: false, shown: `${v.major}.${v.minor}.${v.patch}` };
}

/**
 * 登记服务器上的项目前探测（2.4、3.6 的 ws.probeProject）：realpath、是不是目录、是不是 git 仓库、默认分支、git 版本。
 * 服务器的 git 低于 2.38 不让登记，给升级的说明（第 20 节第 5 题）。连不上、目录不对的，problem 里写原因。
 * distro 是这台机器探测到的发行版（给升级命令用）。
 */
export async function probeRemoteProjectDir(
  io: Pick<RemoteWorkspaceIo, "probeProject" | "machineName">,
  distro: { id: string | null; idLike: readonly string[] } | null,
  rootPath: string,
): Promise<ProjectProbe> {
  const name = io.machineName;
  if (!rootPath.startsWith("/")) return { isGitRepo: false, defaultBranch: "main", problem: `服务器 ${name} 上的路径要写绝对路径：${rootPath}` };
  let r;
  try {
    r = await io.probeProject(rootPath);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { isGitRepo: false, defaultBranch: "main", problem: isMachineUnavailableError(e) ? `服务器 ${name} 现在连不上，连上后才能登记项目` : msg };
  }
  if (r.realPath === null) return { isGitRepo: false, defaultBranch: "main", problem: `服务器 ${name} 上没有 ${rootPath}` };
  if (!r.isDir) return { isGitRepo: false, defaultBranch: "main", rootPath: r.realPath, problem: `服务器 ${name} 上的 ${r.realPath} 不是目录` };
  const old = gitTooOld(r.gitVersion);
  if (!old.ok) {
    const hint = installHint("git", distro ?? { id: null, idLike: [] }, true);
    const how = hint.command ? `在服务器上跑：${hint.command}` : `${hint.note ? `${hint.note}` : ""}参考 ${hint.docUrl}`;
    return {
      isGitRepo: r.isGitRepo,
      defaultBranch: r.defaultBranch ?? "main",
      rootPath: r.realPath,
      problem: `服务器 ${name} 上的 git 是 ${old.shown}，要 ${REMOTE_REQUIREMENTS.git} 以上才能登记项目。请先升级 git：${how}`,
    };
  }
  return { isGitRepo: r.isGitRepo, defaultBranch: r.defaultBranch ?? "main", rootPath: r.realPath };
}
