// SPDX-License-Identifier: GPL-3.0-or-later
// "新建 Agent"表单的数据（m2-spec 6.1）：选项目和工作区，或者新开 worktree；拼 agent.create、workspace.create 的请求体。
// 纯函数，便于测试。
import type { AgentPreset, Workspace } from "@opendots/contracts";
import type { InputOf } from "../../api/commands.ts";

export interface AgentFormState {
  projectId: string;
  /** existing：用已有的 ready 工作区；new：先新开 worktree。 */
  workspaceMode: "existing" | "new";
  workspaceId: string;
  baseRef: string;
  shortName: string;
  title: string;
  brief: string;
  preset: AgentPreset;
  network: boolean;
  /** 空字符串：用 Codex 的默认模型。 */
  model: string;
  reasoningEffort: string;
  /** 改动范围，一行一个路径或 glob；空的表示不声明。 */
  changeScope: string;
  allowSharedWrite: boolean;
}

export const EMPTY_AGENT_FORM: AgentFormState = {
  projectId: "",
  workspaceMode: "existing",
  workspaceId: "",
  baseRef: "",
  shortName: "",
  title: "",
  brief: "",
  preset: "workspace_write",
  network: false,
  model: "",
  reasoningEffort: "",
  changeScope: "",
  allowSharedWrite: false,
};

/** Codex 的推理强度（model_reasoning_effort）。 */
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;

/** 能选的工作区：这个项目的、ready 的；合并用的临时工作区不给 Agent 用。 */
export function selectableWorkspaces(list: readonly Workspace[], projectId: string): Workspace[] {
  return list.filter((w) => w.projectId === projectId && w.status === "ready" && w.kind !== "merge_temp");
}

const orNull = (s: string): string | null => (s.trim() ? s.trim() : null);

/** 一行一个，去掉空行和重复。 */
export function parseLines(s: string): string[] {
  return [...new Set(s.split("\n").map((x) => x.trim()).filter(Boolean))];
}

/** 表单里没填好的一处：field 是哪个字段（表单把说明标在它下面）。 */
export interface AgentFormIssue {
  field: "projectId" | "workspaceId" | "title" | "brief";
  text: string;
}

/**
 * 表单里还缺什么，按字段；空数组表示可以提交。workspaces 是当前的工作区列表（判断选中的还能不能用）。
 * 新开 worktree 的，先提交 workspace.create，等它变成 ready 再提交 agent.create（m2-spec 6.1 要 ready 的工作区）。
 */
export function agentFormIssues(f: AgentFormState, workspaces: readonly Workspace[]): AgentFormIssue[] {
  const out: AgentFormIssue[] = [];
  if (!f.projectId) out.push({ field: "projectId", text: "请选一个项目" });
  if (f.workspaceMode === "existing") {
    if (!f.workspaceId) out.push({ field: "workspaceId", text: "请选一个工作区，或者新开 worktree" });
    else if (f.projectId && !selectableWorkspaces(workspaces, f.projectId).some((w) => w.id === f.workspaceId)) {
      out.push({ field: "workspaceId", text: "选中的工作区现在不能用（还没 ready）" });
    }
  } else if (f.projectId) {
    // 还没点“新开 worktree”：没有工作区可用，提交了服务端也会拒绝
    out.push({ field: "workspaceId", text: "先新开 worktree，建好之后再提交" });
  }
  if (!f.title.trim()) out.push({ field: "title", text: "请填写标题" });
  if (!f.brief.trim()) out.push({ field: "brief", text: "请写任务简报" });
  return out;
}

/** 表单里还缺什么（agentFormIssues 的说明）；空数组表示可以提交。 */
export function agentFormProblems(f: AgentFormState, workspaces: readonly Workspace[]): string[] {
  return agentFormIssues(f, workspaces).map((x) => x.text);
}

export function workspaceCreateBody(f: Pick<AgentFormState, "projectId" | "baseRef" | "shortName">): InputOf<"workspace.create"> {
  return { projectId: f.projectId, baseRef: orNull(f.baseRef), shortName: orNull(f.shortName) };
}

export function agentCreateBody(f: AgentFormState, workspaceId: string): InputOf<"agent.create"> {
  const scope = parseLines(f.changeScope);
  return {
    workspaceId,
    title: f.title.trim(),
    brief: f.brief,
    preset: f.preset,
    network: f.network,
    model: orNull(f.model),
    reasoningEffort: orNull(f.reasoningEffort),
    changeScope: scope.length ? scope : null,
    allowSharedWrite: f.allowSharedWrite,
  };
}

/** 命令结果里的编号（{ workspaceId } / { agentId }，旧写法 { id }）。 */
export function resultId(result: unknown, key: string): string | null {
  const r = result as Record<string, unknown> | null | undefined;
  if (r && typeof r[key] === "string") return r[key] as string;
  if (r && typeof r.id === "string") return r.id;
  return null;
}
