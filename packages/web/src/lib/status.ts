// SPDX-License-Identifier: GPL-3.0-or-later
// 各种状态统一映射到几种色调，网页上同一种意思用同一种颜色（m1-spec 2.3）。
// 网页只从 contracts 引类型：引它的值会把全部 zod schema 打进包里，所以几个常量在这里另写一份。
import type { AgentStatus, WorkOrderStatus } from "@opendots/contracts";

/** 任务单的结束状态（contracts 的 WORK_ORDER_TERMINAL）。 */
export const WORK_ORDER_DONE: readonly WorkOrderStatus[] = ["completed", "partially_completed", "failed", "canceled", "rejected"];

/** 可以直接给 Agent 发消息的状态（4.9 表：stopping、archived 拒绝）。 */
export function agentAcceptsMessages(s: AgentStatus): boolean {
  return s !== "stopping" && s !== "archived";
}

/** 这一轮正在进行，可以中断。 */
export function agentInterruptible(s: AgentStatus): boolean {
  return s === "running" || s === "waiting";
}

/** 可以停止：还没停、也没归档。 */
export function agentStoppable(s: AgentStatus): boolean {
  return s !== "stopped" && s !== "stopping" && s !== "archived";
}

export const AGENT_STATUSES: readonly AgentStatus[] = [
  "queued",
  "starting",
  "running",
  "waiting",
  "finishing",
  "idle",
  "completed",
  "limited",
  "stopping",
  "stopped",
  "interrupted",
  "failed",
  "archived",
];

export type Tone = "active" | "wait" | "ok" | "warn" | "bad" | "muted";

const TONES: Record<string, Tone> = {
  // 正在进行
  running: "active",
  starting: "active",
  finishing: "active",
  creating: "active",
  initializing: "active",
  working: "active",
  in_progress: "active",
  preparing: "active",
  checking: "active",
  applying: "active",
  // 在等
  queued: "wait",
  waiting: "wait",
  pending: "wait",
  submitted: "wait",
  input_required: "wait",
  proposed: "wait",
  held: "wait",
  answered: "wait",
  unread: "wait",
  // 正常
  idle: "ok",
  completed: "ok",
  ready: "ok",
  passed: "ok",
  merged: "ok",
  done: "ok",
  approved: "ok",
  resolved: "ok",
  delivered: "ok",
  active: "ok",
  // 需要留意
  paused: "warn",
  limited: "warn",
  stopping: "warn",
  context_full: "warn",
  partially_completed: "warn",
  blocked: "warn",
  timed_out: "warn",
  // 出错
  error: "bad",
  failed: "bad",
  init_failed: "bad",
  conflicted: "bad",
  check_failed: "bad",
  rejected: "bad",
  declined: "bad",
  // 结束、不再活动
  stopped: "muted",
  archived: "muted",
  removing: "muted",
  removed: "muted",
  interrupted: "muted",
  cancelled: "muted",
  canceled: "muted",
  expired: "muted",
  superseded: "muted",
  skipped: "muted",
  dropped: "muted",
  ended: "muted",
  read: "muted",
};

export function statusTone(status: string): Tone {
  return TONES[status] ?? "muted";
}
