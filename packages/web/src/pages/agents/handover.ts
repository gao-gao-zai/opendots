// SPDX-License-Identifier: GPL-3.0-or-later
// "交给 Dot 接管"（m2-spec 6.3）：哪些 Dot、哪些任务单能选，不能选的写明原因。纯函数，便于测试。
// 服务端照样校验；这里只是让你在提交前就看到为什么不行。
import type { Agent, DotListItem, WorkOrder } from "@opendots/contracts";
import { PRESET_RANK, isOldToolset } from "../../lib/status.ts";
import { preset as presetLabel } from "../../i18n/zh.ts";

/** Agent 本身能不能交出去（第 1 条）：没有 Dot、也没归档。 */
export function handoverAgentProblem(a: Agent): string | null {
  if (a.dotId !== null) return "它已经归某个 Dot 管了";
  if (a.status === "archived") return "它已经归档了，重新打开后才能交出去";
  return null;
}

/**
 * 这个 Dot 能不能接管（第 2、3、4、6 条）。projectId 是 Agent 的工作区所在的项目，查不到时传 null（不拦，交给服务端）。
 */
export function handoverDotProblem(a: Agent, dot: DotListItem, projectId: string | null): string | null {
  if (dot.role === "chief") return "总 Dot 不能有 Agent";
  if (a.executionKind === "host" && !dot.allowHostAgents) return "它没有开启允许电脑任务，请先在 Dot 设置中开启";
  if (a.executionKind === "host" && typeof dot.toolsetVersion === "number" && dot.toolsetVersion < 6) return "它还在旧会话上，新开会话后才能接管电脑任务";
  if (a.executionKind !== "host" && projectId !== null && !dot.projectIds.includes(projectId)) return "它没绑定这个 Agent 所在的项目，先在 Dot 的设置里绑定";
  if (PRESET_RANK[a.preset] > PRESET_RANK[dot.permissionCeiling]) {
    return `Agent 的权限（${presetLabel[a.preset]}）超过了它的上限（${presetLabel[dot.permissionCeiling]}）`;
  }
  if (isOldToolset(dot.toolsetVersion)) return "它还在旧会话上，新开会话后才能接管";
  return null;
}

/** 能挂的任务单（第 5 条）：这个 Dot 办理的、进行中或需要补充信息的。 */
export function handoverWorkOrders(dotId: string, list: readonly WorkOrder[]): WorkOrder[] {
  return list.filter((w) => !w.managed && w.dotId === dotId && (w.status === "working" || w.status === "input_required"));
}

/** 下拉框的一项：能选的排前面，不能选的灰掉并写原因。 */
export interface HandoverChoice {
  dot: DotListItem;
  problem: string | null;
}

export function handoverChoices(a: Agent, dots: readonly DotListItem[], projectId: string | null): HandoverChoice[] {
  return dots
    .map((dot) => ({ dot, problem: handoverDotProblem(a, dot, projectId) }))
    .sort((x, y) => Number(x.problem !== null) - Number(y.problem !== null) || x.dot.name.localeCompare(y.dot.name));
}
