// SPDX-License-Identifier: GPL-3.0-or-later
// 工作区给人看的名字（设计稿 README 第 7 条：不出现内部 id）：按谁在用它来叫——任务单“#12 登录页加记住我”、
// 在里面干活的 Agent「实现记住我」；分支只写平台起的那段短名（remember-me），完整的路径和分支名放进悬停提示和“…”菜单。
// 用在设置 · 工作区和新建 Agent 的工作区选择里。
import { useMemo } from "react";
import type { Agent, WorkOrder, Workspace } from "@opendots/contracts";
import { useAgents, useWorkOrderIndexRows } from "../../api/queries.ts";
import { label, t, workspaceKind } from "../../i18n/zh.ts";
import { workOrderNumbers } from "../work-orders/workOrders.ts";

/**
 * 分支名里人起的那段：平台建的分支是 `opendots/<任务单编号|adhoc>-<短名>[-2]`（server/src/git/worktree.ts 的 baseBranchName），
 * 去掉前缀和编号；不是平台起的分支原样返回。没有分支返回 null。
 */
export function branchSuffix(w: Pick<Workspace, "branch" | "workOrderId">): string | null {
  const b = w.branch;
  if (!b) return null;
  if (!b.startsWith("opendots/")) return b;
  const rest = b.slice("opendots/".length);
  for (const head of [w.workOrderId, "adhoc"]) {
    if (head && rest.startsWith(`${head}-`) && rest.length > head.length + 1) return rest.slice(head.length + 1);
  }
  // 编号对不上（比如任务单换了）：去掉一段像编号的前缀（wo_ 加一串 uuid）
  return rest.replace(/^[a-z]+_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}-/i, "") || rest;
}

/** 谁在用这个工作区：它属于的任务单（带编号），在里面干活的 Agent（最近动过的在前）。 */
export interface WorkspaceOwner {
  workOrder: { id: string; label: string } | null;
  agents: { id: string; title: string }[];
}

export function workspaceOwner(
  w: Pick<Workspace, "id" | "workOrderId">,
  workOrders: ReadonlyMap<string, Pick<WorkOrder, "id" | "title">>,
  numbers: ReadonlyMap<string, number>,
  agents: readonly Pick<Agent, "id" | "title" | "workspaceId" | "updatedAt">[],
): WorkspaceOwner {
  const wo = w.workOrderId ? workOrders.get(w.workOrderId) : undefined;
  const n = w.workOrderId ? numbers.get(w.workOrderId) : undefined;
  return {
    workOrder: wo ? { id: wo.id, label: n === undefined ? wo.title : `#${n} ${wo.title}` } : null,
    agents: agents
      .filter((a) => a.workspaceId === w.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((a) => ({ id: a.id, title: a.title })),
  };
}

/** “Agent「实现记住我」”，好几个时“Agent「实现记住我」等 2 个”；没有时 null。 */
export function agentsText(agents: readonly { title: string }[]): string | null {
  const first = agents[0];
  return first ? t.settings.wsAgents(first.title, agents.length) : null;
}

/**
 * 一行里放得下的名字（新建 Agent 的工作区下拉框）：项目根目录写“项目根目录”；worktree 写任务单（没有时写“worktree”）加分支短名。
 */
export function workspaceOptionLabel(w: Pick<Workspace, "kind" | "branch" | "workOrderId">, owner: WorkspaceOwner): string {
  const kind = label(workspaceKind, w.kind);
  if (w.kind === "project_root" || w.kind === "existing_dir") return kind;
  const head = owner.workOrder?.label ?? agentsText(owner.agents) ?? kind;
  const branch = branchSuffix(w);
  return branch ? `${head} · ${branch}` : head;
}

/** 复用全局轻量任务索引和 Agent 列表，给出 workspaceOwner。 */
export function useWorkspaceOwners(): (w: Pick<Workspace, "id" | "workOrderId">) => WorkspaceOwner {
  const workOrders = useWorkOrderIndexRows();
  const agents = useAgents({});
  return useMemo(() => {
    const list = workOrders.data?.items ?? [];
    const byId = new Map(list.map((x) => [x.id, x]));
    const numbers = workOrderNumbers(list);
    const all = agents.data?.items ?? [];
    return (w) => workspaceOwner(w, byId, numbers, all);
  }, [workOrders.data, agents.data]);
}
