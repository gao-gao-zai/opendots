// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 的状态写法：有等你处理的请求时，说清楚要你做什么（等你批准 / 等你批准派出 / 等你回答），琥珀色；
// 没有请求时才用 Agent 自己的状态（运行中、已汇报……）。"等待回复"不说是谁要动，不直接给人看。
// Agent 列表、Agent 页顶栏、抽屉、任务单的计划和名下的 Agent、层级图共用。纯函数，便于测试。
import type { AgentStatus, Request, RequestKind } from "@opendots/contracts";
import { agentStatus, label } from "../../i18n/zh.ts";
import { statusDotKind } from "../../lib/status.ts";
import type { DotKind } from "../../lib/status.ts";

/** Agent 状态的一种写法：圆点颜色、文字，悬停看原来的状态。 */
export interface AgentStatusView {
  kind: DotKind;
  label: string;
  title?: string;
}

/** 请求的种类 → "等你……"（状态那一栏用，短）。 */
export function waitLabel(kind: RequestKind): string {
  switch (kind) {
    case "spawn_approval":
      return "等你批准派出";
    case "agent_question":
    case "dot_question":
      return "等你回答";
    case "dot_proposal":
      return "等你决定";
    default:
      return "等你批准";
  }
}

/** 计划里一步的说明（比状态长一点）：命令审批写"等你批准一条命令"。 */
export function waitStepText(r: Pick<Request, "kind" | "title">): string {
  if (r.kind === "agent_approval") return r.title.startsWith("运行") ? "等你批准一条命令" : "等你批准";
  if (r.kind === "spawn_approval") return "等你批准派出 Agent";
  return waitLabel(r.kind);
}

/** 这个 Agent 等你处理的请求里最早的一条（没有时 null）。 */
export function pendingRequestOf(agentId: string, pending: readonly Request[]): Request | null {
  let first: Request | null = null;
  for (const r of pending) {
    if (r.agentId !== agentId || r.status !== "pending") continue;
    if (!first || r.createdAt < first.createdAt) first = r;
  }
  return first;
}

/**
 * Agent 状态的写法。有等你处理的请求：按请求的种类写，琥珀色；排队等你批准派出（还没建请求列表时）也算。
 * 否则照 Agent 的状态写。悬停提示里留着原来的状态。
 */
export function agentStatusView(
  a: { id: string; status: AgentStatus; queuedReason?: string | null },
  pending: readonly Request[],
): AgentStatusView {
  const base = label(agentStatus, a.status);
  const r = pendingRequestOf(a.id, pending);
  if (r) return { kind: "wait", label: waitLabel(r.kind), title: `Agent 状态：${base}` };
  if (a.status === "queued" && a.queuedReason === "spawn_approval") return { kind: "wait", label: "等你批准派出", title: `Agent 状态：${base}` };
  return { kind: statusDotKind(a.status), label: base };
}
