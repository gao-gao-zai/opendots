// SPDX-License-Identifier: GPL-3.0-or-later
// 所有状态和种类的取值（m1-spec 2.3、5.7）。数据库的 CHECK 约束由这里生成，测试核对两边一致。
import { z } from "zod";

export const DotStatus = z.enum(["idle", "running", "paused", "error", "context_full"]);
export type DotStatus = z.infer<typeof DotStatus>;

// 里程碑 5（m5-spec 13.3）：monthly_cost、total_cost（第 6.5 节）、account_limit（外部大脑额度用完，第 2.14 节）、
// builtin_tool（外部大脑调了自带工具，第 2.16 节）。
// 里程碑 6（m6-spec 4.7）：platform = 全局暂停（platform.pause）停下的，platform.resume 只恢复这一种。
export const DotPauseReason = z.enum([
  "user",
  "runaway_tool_calls",
  "runaway_model_requests",
  "daily_cost",
  "monthly_cost",
  "total_cost",
  "account_limit",
  "builtin_tool",
  "platform",
]);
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

/**
 * 统一档位（m4-spec 3.1，D-257），从严到宽：只读、每步审批、工作区可写、完全访问。联网是单独的开关。
 * 编号沿用里程碑 1 的三个预设，只新加 ask（m4-spec 3.6）：老事件、老会话里的取值意思不变。
 */
export const AgentPreset = z.enum(["read_only", "ask", "workspace_write", "full_access"]);
export type AgentPreset = z.infer<typeof AgentPreset>;
/** 从严到宽的顺序（m4-spec 3.1）：比较的是"不经批准能做到什么"。Dot 的权限上限按它比较。 */
export const PRESET_RANK: Record<AgentPreset, number> = { read_only: 0, ask: 1, workspace_write: 2, full_access: 3 };
/** 档位的名字（m4-spec 3.1）。网页另有一份（web/src/i18n/zh.ts）。 */
export const PRESET_LABEL: Record<AgentPreset, string> = {
  read_only: "只读",
  ask: "每步审批",
  workspace_write: "工作区可写",
  full_access: "完全访问",
};
/**
 * 工具集第 1～3 版 agent_spawn 的 preset 取值（m4-spec 8.1）：三个老预设，冻结不改。
 * 交给模型的 JSON Schema 一个字节都不变；第 3 版不能选 ask。
 */
export const LegacyAgentPreset = z.enum(["read_only", "workspace_write", "full_access"]);
export type LegacyAgentPreset = z.infer<typeof LegacyAgentPreset>;

/** 智能体运行时的种类（m4-spec 2.2，D-356）。Agent.driver、Account.driver、AgentDriver.kind 都用它。 */
export const RuntimeKind = z.enum(["codex", "claude", "acp", "builtin", "antigravity"]);
export type RuntimeKind = z.infer<typeof RuntimeKind>;
/**
 * 外部智能体条目从哪来（m4-spec 2.3）：内置、ACP 官方注册表、你填的本地命令。
 * 里程碑 7（m7-spec 8.1）加 machine：机器连上、探测过后自动建的 Codex@<机器名>、Claude@<机器名>，不能手动加、不能删。
 */
export const RuntimeSource = z.enum(["builtin", "registry", "local", "machine"]);
export type RuntimeSource = z.infer<typeof RuntimeSource>;
/** 条目最近一次检测的结果（m4-spec 2.2、第 7 节）。unknown 是还没检测完。数据库有 CHECK（agent_runtimes.state）。 */
export const RuntimeState = z.enum(["ready", "not_installed", "needs_auth", "error", "unknown"]);
export type RuntimeState = z.infer<typeof RuntimeState>;
/** Claude 条目的认证方式（m4-spec 5.6，D-261）。 */
export const ClaudeAuth = z.enum(["api_key", "subscription"]);
export type ClaudeAuth = z.infer<typeof ClaudeAuth>;
/** Antigravity 条目的认证方式：本机 OAuth 或 API 密钥。 */
export const AntigravityAuth = z.enum(["oauth", "api_key"]);
export type AntigravityAuth = z.infer<typeof AntigravityAuth>;

export const AgentTurnStatus = z.enum(["running", "completed", "interrupted", "failed"]);
export type AgentTurnStatus = z.infer<typeof AgentTurnStatus>;

export const TurnEndKind = z.enum(["normal", "interrupt", "usage_limit", "failure"]);
export type TurnEndKind = z.infer<typeof TurnEndKind>;

// 里程碑 5：budget = 代理因花费上限拒绝（m5-spec 2.4、4.11）。
export const TurnFailureKind = z.enum(["usage_limit", "context", "other", "budget"]);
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
  "workflow_approval",
  "agent_approval",
  "agent_question",
  "dot_question",
  "workspace_request",
  "spawn_approval",
  "command_config_approval",
  "dot_proposal",
  "builtin_suggestion",
  "info_approval",
  // 里程碑 5（m5-spec 7.3，迁移 010 加进 CHECK）。
  "schedule_request",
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
  "goal_follow_up",
  "work_order_overdue",
  "work_order_unaccepted",
  "work_order_closed",
  "agent_update",
  "dot_wake_limited",
  "info_mcp_changed",
  // 里程碑 3（m3-spec 8.4）。usage_warning 保留（旧通知照常显示），不再产生。
  "compaction_failed",
  "user_profile_changed",
  // 里程碑 5（m5-spec 13.3）。
  "api_token_claimed",
  "api_token_expiring",
  "budget_warning",
  "budget_reached",
  "budget_resumed",
  "work_order_budget_reached",
  "schedule_missed",
  "price_unknown",
  "dot_builtin_tool",
  "vault_unlock_failures",
  "vault_reset",
  "workspace_repair_failed",
  "runtime_reinstall_needed",
  "cost_untracked",
  // 里程碑 6（m6-spec 4.9 第 2 点）：换了安装位置，opendots-mcp 的命令要重新复制。
  "install_moved",
  // 里程碑 6（m6-spec 6.5）：免安装版挪了位置，登录时自启改成指向这一份。
  "autostart_repointed",
  // 里程碑 7（m7-spec 2.6、2.7、12.3）：和服务器的连接断了、重连后清理的结果。
  "machine_link",
  "machine_cleaned",
  // 里程碑 7（m7-spec 10.3）：在服务器上 clone 没成，或者 clone 好了但没能登记成项目。
  "project_clone",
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
  // 里程碑 5：定时任务到点（m5-spec 7.5）；花费提醒（held 的平台消息，第 6.5、6.7 节）。
  "scheduled_task",
  "budget_notice",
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
// 里程碑 5（m5-spec 13.3）：native = 外部大脑自己压缩；handover = 第二层兜底的接替。只在 payload 里。
export const CompactionMethod = z.enum(["in_prefix", "serialized", "native", "handover"]);
export type CompactionMethod = z.infer<typeof CompactionMethod>;
/** 压缩前存记忆那一轮的结果（m3-spec 2.1、7.4）。 */
export const MemoryFlushResult = z.enum(["pending", "done", "cut_short", "skipped"]);
export type MemoryFlushResult = z.infer<typeof MemoryFlushResult>;
/** Dot 一轮的用途（m3-spec 2.2、7.11）：正常处理投递、压缩前存记忆、生成摘要。 */
export const DotTurnPurpose = z.enum(["batch", "memory_flush", "compaction_summary", "goal_preview", "private_chat"]);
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

/** runtime：检测外部智能体条目的短命进程（m4-spec 7.1；第 15 节第 15 条：崩溃后重启时照样按记录清理）。 */
// 里程碑 5：dot = 外部大脑的进程（m5-spec 2.13，迁移 009 加进 CHECK）。
export const ProcessOwnerKind = z.enum(["agent", "check_run", "workspace", "runtime", "dot"]);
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
  // 里程碑 7（m7-spec 4.4～4.6）：和服务器的连接断了。重连后确认清掉、或者你放弃了进程时用；和 restart_cleanup 一样只改 sessionLoaded。
  "machine_lost",
]);
export type TerminateReason = z.infer<typeof TerminateReason>;

export const EffectStatus = z.enum(["pending", "running", "succeeded", "failed", "cancelled"]);
export type EffectStatus = z.infer<typeof EffectStatus>;

export const SendMode = z.enum(["queue", "steer", "interrupt_then_send"]);
export type SendMode = z.infer<typeof SendMode>;

// 里程碑 5：client = 外部程序令牌（m5-spec 5.6）。
export const Actor = z.enum(["user", "dot", "runtime", "adapter", "executor", "mcp", "watchdog", "timer", "process", "startup", "client"]);
export type Actor = z.infer<typeof Actor>;

export const WindowsSandboxMode = z.enum(["auto", "mxc", "elevated"]);
export type WindowsSandboxMode = z.infer<typeof WindowsSandboxMode>;

export const StreamKind = z.enum(["dot", "agent", "project", "system"]);
export type StreamKind = z.infer<typeof StreamKind>;

// ---- 里程碑 5（m5-spec 13.3） ----

/** 花费从哪里来（m5-spec 6.1）。迁移 010 的 agent_turns.cost_source 列，不加 CHECK。 */
export const CostSource = z.enum(["measured", "proxy_estimate", "token_estimate", "agent_reported", "unmetered", "unknown_auth"]);
export type CostSource = z.infer<typeof CostSource>;
/** 外部智能体的花费来源（AgentTurn.spend.source，m5-spec 6.2）：没有 measured。 */
export const SpendSource = z.enum(["proxy_estimate", "token_estimate", "agent_reported", "unmetered", "unknown_auth"]);
export type SpendSource = z.infer<typeof SpendSource>;

/** 定时任务的状态（m5-spec 7.1，迁移 010 的 CHECK）。 */
export const ScheduledTaskStatus = z.enum(["active", "paused", "ended", "deleted"]);
export type ScheduledTaskStatus = z.infer<typeof ScheduledTaskStatus>;

/** 外部程序令牌的档位、状态（m5-spec 5.1、5.2；状态在迁移 011 的 CHECK 里）。 */
export const ApiTokenScope = z.enum(["read", "operate", "admin"]);
export type ApiTokenScope = z.infer<typeof ApiTokenScope>;
export const ApiTokenStatus = z.enum(["pending", "active", "revoked"]);
export type ApiTokenStatus = z.infer<typeof ApiTokenStatus>;

/** 密钥库的模式（m5-spec 9）。 */
export const VaultMode = z.enum(["default", "passphrase"]);
export type VaultMode = z.infer<typeof VaultMode>;

/** 服务的关口（m5-spec 10.8）。 */
export const Gate = z.enum(["open", "locked", "confirm_move", "maintenance"]);
export type Gate = z.infer<typeof Gate>;

// ---- 里程碑 6（m6-spec 4.7） ----

/** 全局暂停、继续是从哪里点的（m6-spec 4.7）：网页会话，或者托盘经控制通道发来的（actor 都是 user）。 */
export const PlatformPauseVia = z.enum(["web", "tray"]);
export type PlatformPauseVia = z.infer<typeof PlatformPauseVia>;
