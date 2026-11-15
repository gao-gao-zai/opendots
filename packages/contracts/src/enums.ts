// SPDX-License-Identifier: GPL-3.0-or-later
// 所有状态和种类的取值（m1-spec 2.3、5.7）。数据库的 CHECK 约束由这里生成，测试核对两边一致。
import { z } from "zod";

export const DotStatus = z.enum(["idle", "running", "paused", "error", "context_full"]);
export type DotStatus = z.infer<typeof DotStatus>;

export const DotPauseReason = z.enum(["user", "runaway_tool_calls", "runaway_model_requests", "daily_cost"]);
export type DotPauseReason = z.infer<typeof DotPauseReason>;

export const DotSessionStatus = z.enum(["active", "ended"]);

export const WorkOrderStatus = z.enum([
  "submitted",
  "working",
  "input_required",
  "completed",
  "partially_completed",
  "failed",
  "canceled",
  "rejected",
]);
export type WorkOrderStatus = z.infer<typeof WorkOrderStatus>;
export const WORK_ORDER_TERMINAL: readonly WorkOrderStatus[] = [
  "completed",
  "partially_completed",
  "failed",
  "canceled",
  "rejected",
];

export const PlanStepStatus = z.enum(["pending", "in_progress", "done", "blocked", "skipped"]);
export type PlanStepStatus = z.infer<typeof PlanStepStatus>;

export const WorkspaceKind = z.enum(["project_root", "existing_dir", "worktree", "merge_temp"]);
export type WorkspaceKind = z.infer<typeof WorkspaceKind>;
export const WorkspaceStatus = z.enum(["creating", "initializing", "ready", "init_failed", "removing", "removed"]);
export type WorkspaceStatus = z.infer<typeof WorkspaceStatus>;

export const AgentStatus = z.enum([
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
]);
export type AgentStatus = z.infer<typeof AgentStatus>;

/** 占并发名额的状态（2.3）。`stopping` 另看 `stopTimedOut`。 */
export const AGENT_HOLDS_SLOT: readonly AgentStatus[] = ["starting", "running", "waiting", "finishing", "stopping"];
/** 可写 Agent 占写锁的状态（2.3）。`stopping` 一直占到检查点提交完成。 */
export const AGENT_HOLDS_WRITE_LOCK: readonly AgentStatus[] = ["starting", "running", "waiting", "finishing", "stopping"];
/** 可以继续发消息的空闲状态（2.3、4.9）。 */
export const AGENT_RESUMABLE_IDLE: readonly AgentStatus[] = ["idle", "completed", "interrupted", "failed", "stopped"];

export const AgentPreset = z.enum(["read_only", "workspace_write", "full_access"]);
export type AgentPreset = z.infer<typeof AgentPreset>;
export const PRESET_RANK: Record<AgentPreset, number> = { read_only: 0, workspace_write: 1, full_access: 2 };

export const AgentTurnStatus = z.enum(["running", "completed", "interrupted", "failed"]);
export type AgentTurnStatus = z.infer<typeof AgentTurnStatus>;

export const TurnEndKind = z.enum(["normal", "interrupt", "usage_limit", "failure"]);
export type TurnEndKind = z.infer<typeof TurnEndKind>;

export const TurnFailureKind = z.enum(["usage_limit", "context", "other"]);
export type TurnFailureKind = z.infer<typeof TurnFailureKind>;

export const ItemType = z.enum([
  "user_message",
  "assistant_message",
  "reasoning",
  "command",
  "file_change",
  "approval_request",
  "question",
  "compaction",
  "error",
  "notice",
]);
export type ItemType = z.infer<typeof ItemType>;
export const ItemStatus = z.enum(["in_progress", "completed", "failed", "declined"]);
export type ItemStatus = z.infer<typeof ItemStatus>;

export const RequestKind = z.enum([
  "agent_approval",
  "agent_question",
  "dot_question",
  "workspace_request",
  "spawn_approval",
  "command_config_approval",
]);
export type RequestKind = z.infer<typeof RequestKind>;
export const RequestStatus = z.enum(["pending", "answered", "resolved", "expired", "cancelled"]);
export type RequestStatus = z.infer<typeof RequestStatus>;
export const ResponseCapability = z.enum(["live", "message", "not_resumable", "platform"]);
export type ResponseCapability = z.infer<typeof ResponseCapability>;

export const NotificationKind = z.enum([
  "usage_warning",
  "dot_auto_paused",
  "dot_error",
  "context_full",
  "stop_timed_out",
  "approval_waiting",
  "question_waiting",
  "merge_needs_clean_worktree",
  "platform_lock_file",
  "init_failed",
  "agent_limited_no_reset",
  "codex_login_required",
  "driver_version",
  "restart_summary",
  "checkpoint_failed",
]);
export type NotificationKind = z.infer<typeof NotificationKind>;
export const NotificationStatus = z.enum(["unread", "read"]);

export const DeliveryStatus = z.enum(["held", "pending", "delivered", "dropped"]);
export type DeliveryStatus = z.infer<typeof DeliveryStatus>;
export const DeliverySource = z.enum(["user", "platform", "agent", "external"]);
export type DeliverySource = z.infer<typeof DeliverySource>;
/** 投递种类（3.3）。 */
export const DeliveryKind = z.enum([
  "user_message",
  "user_reply",
  "user_agent_action",
  "agent_report",
  "agent_no_report",
  "interim",
  "agent_question",
  "agent_error",
  "agent_limited",
  "agent_stopped",
  "agent_message_undelivered",
  "check_result",
  "check_artifacts",
  "scope_violation",
  "conflict_warning",
  "merge_result",
  "merge_conflict",
  "merge_check_failed",
  "target_branch_busy",
  "init_failed",
  "plan_dependency_ready",
  "watchdog",
  "platform_notice",
]);
export type DeliveryKind = z.infer<typeof DeliveryKind>;

export const CommandConfigKind = z.enum(["check", "init"]);
export type CommandConfigKind = z.infer<typeof CommandConfigKind>;
export const CommandConfigStatus = z.enum(["proposed", "approved", "rejected", "superseded"]);
export type CommandConfigStatus = z.infer<typeof CommandConfigStatus>;

export const CheckRunKind = z.enum(["check", "init", "merge_check"]);
export type CheckRunKind = z.infer<typeof CheckRunKind>;
export const CheckRunStatus = z.enum(["running", "passed", "failed", "timed_out", "cancelled"]);
export type CheckRunStatus = z.infer<typeof CheckRunStatus>;

export const MergeStatus = z.enum([
  "queued",
  "preparing",
  "checking",
  "applying",
  "merged",
  "conflicted",
  "check_failed",
  "blocked",
  "failed",
]);
export type MergeStatus = z.infer<typeof MergeStatus>;

export const ProcessOwnerKind = z.enum(["agent", "check_run", "workspace"]);
export type ProcessOwnerKind = z.infer<typeof ProcessOwnerKind>;
export const ProcessStatus = z.enum(["running", "exited"]);
export const TerminateReason = z.enum([
  "stop",
  "command_timeout",
  "idle_close",
  "archive",
  "config_mismatch",
  "restart_cleanup",
  "check_timeout",
]);
export type TerminateReason = z.infer<typeof TerminateReason>;

export const EffectStatus = z.enum(["pending", "running", "succeeded", "failed", "cancelled"]);
export type EffectStatus = z.infer<typeof EffectStatus>;

export const SendMode = z.enum(["queue", "steer", "interrupt_then_send"]);
export type SendMode = z.infer<typeof SendMode>;

export const Actor = z.enum(["user", "dot", "runtime", "adapter", "executor", "mcp", "watchdog", "timer", "process", "startup"]);
export type Actor = z.infer<typeof Actor>;

export const WindowsSandboxMode = z.enum(["auto", "mxc", "elevated"]);
export type WindowsSandboxMode = z.infer<typeof WindowsSandboxMode>;

export const StreamKind = z.enum(["dot", "agent", "project", "system"]);
export type StreamKind = z.infer<typeof StreamKind>;
