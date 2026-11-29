// SPDX-License-Identifier: GPL-3.0-or-later
// DotRuntime 和 HTTP 层要用的几个工作区读取（6.5、D-107），以及登记项目前的探测。
import type { Agent, DotToolParams, Workspace } from "@opendots/contracts";
import { GitError, type Git } from "../git/index.ts";
import type { DocDiffPage } from "../dot/deps.ts";
import type { ReadStore } from "../types.ts";
import { docDiff, workspaceRead, type ReadResult } from "../workspace/read.ts";

function textOrThrow(r: ReadResult): string {
  if (r.kind === "error") throw new Error(r.message);
  return r.truncated ? `${r.text}\n\n（内容太长，已截断）` : r.text;
}

function docRulesOf(store: ReadStore, ws: Workspace): string[] {
  return store.get("projects", ws.projectId)?.docRules ?? [];
}

export function workspaceReadFor(deps: { git: Git; store: ReadStore }) {
  return async (ws: Workspace, params: DotToolParams<"specialist", "workspace_read">): Promise<string> => {
    const { workspaceId: _id, ...rest } = params;
    const r = await workspaceRead({ git: deps.git, workspacePath: ws.path, docRules: docRulesOf(deps.store, ws), params: rest });
    return textOrThrow(r);
  };
}

export function docDiffFor(deps: { git: Git; store: ReadStore }) {
  /** offset 是码点偏移（上一页的 nextOffset）；分页由 agent_read 的 cursor 接上（m7-spec 7.6）。 */
  return async (agent: Agent, path: string, offset: number): Promise<DocDiffPage> => {
    if (agent.executionKind === "host" || !agent.workspaceId) throw new Error("电脑任务不适用项目文档 diff");
    const ws = deps.store.get("workspaces", agent.workspaceId);
    if (!ws) throw new Error("工作区不存在");
    if (!agent.startCommit) throw new Error("这个 Agent 还没有起点提交，看不了 diff");
    const r = await docDiff({ git: deps.git, workspacePath: ws.path, startCommit: agent.startCommit, path, docRules: docRulesOf(deps.store, ws), offset });
    if (r.kind === "error") throw new Error(r.message);
    return { text: r.text, nextOffset: r.nextOffset };
  };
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
