// SPDX-License-Identifier: GPL-3.0-or-later
// 所有状态和种类的取值（m1-spec 2.3、5.7）。数据库的 CHECK 约束由这里生成，测试核对两边一致。
import { z } from "zod";

export const DotStatus = z.enum(["idle", "running", "paused", "error", "context_full"]);
export type DotStatus = z.infer<typeof DotStatus>;

export const DotPauseReason = z.enum(["user", "runaway_tool_calls", "runaway_model_requests", "daily_cost"]);
export type DotPauseReason = z.infer<typeof DotPauseReason>;

export const DotSessionStatus = z.enum(["active", "ended"]);

/** Dot 的身份（m2-spec 2.2、2.4）：总 Dot 最多一个；建好后不能改。 */
export const DotRole = z.enum(["chief", "specialist"]);
export type DotRole = z.infer<typeof DotRole>;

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
/** 任务单的来源（m2-spec 2.2）：你交代、Dot 登记的，或者总 Dot 下发的。 */
export const WorkOrderOrigin = z.enum(["user", "dot"]);
export type WorkOrderOrigin = z.infer<typeof WorkOrderOrigin>;
/** 总 Dot 下的单是不是由你的消息引起的（m2-spec 3.4）。 */
export const WorkOrderTrigger = z.enum(["user", "other"]);
export type WorkOrderTrigger = z.infer<typeof WorkOrderTrigger>;
export const WORK_ORDER_TERMINAL: readonly WorkOrderStatus[] = [
  "completed",
  "partially_completed",
  "failed",
  "canceled",
  "rejected",
];
/** 没结束的任务单（WORK_ORDER_TERMINAL 的补集）。查询时把它当状态条件下推，走 (…, status) 索引，不读已结束的历史。 */
export const WORK_ORDER_OPEN: readonly WorkOrderStatus[] = WorkOrderStatus.options.filter((s) => !WORK_ORDER_TERMINAL.includes(s));

/** Dot 之间的消息（m2-spec 3.5，D-58）：求助、通知。 */
export const DotMailKind = z.enum(["help", "notice"]);
export type DotMailKind = z.infer<typeof DotMailKind>;

/** 信息搜集任务（m2-spec 第 4 节）：只读本地，或只联网，二选一。 */
export const InfoMode = z.enum(["local", "web"]);
export type InfoMode = z.infer<typeof InfoMode>;
export const InfoTaskStatus = z.enum(["awaiting_approval", "queued", "running", "completed", "failed", "stopped", "interrupted"]);
export type InfoTaskStatus = z.infer<typeof InfoTaskStatus>;
export const INFO_TASK_TERMINAL: readonly InfoTaskStatus[] = ["completed", "failed", "stopped", "interrupted"];
/** 没结束的信息搜集任务（INFO_TASK_TERMINAL 的补集）：等批准、排队、在跑。 */
export const INFO_TASK_ACTIVE: readonly InfoTaskStatus[] = InfoTaskStatus.options.filter((s) => !INFO_TASK_TERMINAL.includes(s));
export const InfoFailureKind = z.enum(["timeout", "limit", "model", "interrupted", "stopped", "other"]);
export type InfoFailureKind = z.infer<typeof InfoFailureKind>;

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

/** 没归档的 Agent。状态板、agent_list 默认只列这些；查询时当状态条件下推，不读已归档的历史。 */
export const AGENT_NOT_ARCHIVED: readonly AgentStatus[] = AgentStatus.options.filter((s) => s !== "archived");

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
  "tool_call",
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
  "dot_proposal",
  "info_approval",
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
  "work_order_stalled",
  "work_order_overdue",
  "work_order_unaccepted",
  "work_order_closed",
  "agent_update",
  "dot_wake_limited",
  "info_mcp_changed",
  // 里程碑 3（m3-spec 8.4）。usage_warning 保留（旧通知照常显示），不再产生。
  "compaction_failed",
  "user_profile_changed",
]);
export type NotificationKind = z.infer<typeof NotificationKind>;
export const NotificationStatus = z.enum(["unread", "read"]);

export const DeliveryStatus = z.enum(["held", "pending", "delivered", "dropped"]);
export type DeliveryStatus = z.infer<typeof DeliveryStatus>;
export const DeliverySource = z.enum(["user", "platform", "agent", "external", "dot"]);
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
  "work_order",
  "work_order_update",
  "work_order_result",
  "work_order_canceled",
  "forwarded_report",
  "dot_mail",
  "agent_handover",
  "handover_requests",
  "patrol",
  "stall_detected",
  "info_result",
  "info_failed",
  // 里程碑 3（m3-spec 6.3、8.4）：你改了 Dot 的记忆；用户档案改了（新档案全文）。
  "memory_changed",
  "user_profile",
]);
export type DeliveryKind = z.infer<typeof DeliveryKind>;

// ---------- 里程碑 3：记忆、用户档案、压缩（m3-spec 8.4） ----------

/** 一条记忆的类型（第 13 节第 5 题）：偏好和约定、事实和现状、做法和步骤、教训、去哪里找。数据库有 CHECK（memories.type）。 */
export const MemoryType = z.enum(["preference", "fact", "procedure", "lesson", "reference"]);
export type MemoryType = z.infer<typeof MemoryType>;
/** 记忆的内容从哪来（m3-spec 2.1、6.5）：用户告诉的、自己总结的、Agent 汇报的、其他 Dot 说的、外部内容。 */
export const MemoryOrigin = z.enum(["user", "self", "agent", "dot", "external"]);
export type MemoryOrigin = z.infer<typeof MemoryOrigin>;
/** 删除只改状态，正文留着，撤销时用（m3-spec 3.6）。数据库有 CHECK（memories.status）。 */
export const MemoryStatus = z.enum(["live", "deleted"]);
export type MemoryStatus = z.infer<typeof MemoryStatus>;
/** 一次写入的操作（m3-spec 2.1）。数据库有 CHECK（memory_writes.op）。 */
export const MemoryWriteOp = z.enum(["create", "update", "delete", "restore", "profile"]);
export type MemoryWriteOp = z.infer<typeof MemoryWriteOp>;
/** 谁写的（m3-spec 2.1）。数据库有 CHECK（memory_writes.by_kind）。 */
export const MemoryAuthor = z.enum(["dot", "user"]);
export type MemoryAuthor = z.infer<typeof MemoryAuthor>;
/** 压缩的触发原因（m3-spec 2.1）：到触发点、紧急、你点了"现在压缩"。数据库有 CHECK（dot_compactions.trigger）。 */
export const CompactionTrigger = z.enum(["threshold", "emergency", "manual"]);
export type CompactionTrigger = z.infer<typeof CompactionTrigger>;
/** 压缩走到哪一步（m3-spec 2.4）。数据库有 CHECK（dot_compactions.status）。 */
export const CompactionStatus = z.enum(["saving_memory", "summarizing", "swapping", "completed", "failed"]);
export type CompactionStatus = z.infer<typeof CompactionStatus>;
/** 压缩的结束状态。 */
export const COMPACTION_TERMINAL: readonly CompactionStatus[] = ["completed", "failed"];
/** 摘要怎么生成的（m3-spec 7.5）：沿用前缀，或者照 pi 把对话序列化成文字。 */
export const CompactionMethod = z.enum(["in_prefix", "serialized"]);
export type CompactionMethod = z.infer<typeof CompactionMethod>;
/** 压缩前存记忆那一轮的结果（m3-spec 2.1、7.4）。 */
export const MemoryFlushResult = z.enum(["pending", "done", "cut_short", "skipped"]);
export type MemoryFlushResult = z.infer<typeof MemoryFlushResult>;
/** Dot 一轮的用途（m3-spec 2.2、7.11）：正常处理投递、压缩前存记忆、生成摘要。 */
export const DotTurnPurpose = z.enum(["batch", "memory_flush", "compaction_summary"]);
export type DotTurnPurpose = z.infer<typeof DotTurnPurpose>;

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
