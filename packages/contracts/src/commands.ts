// SPDX-License-Identifier: GPL-3.0-or-later
import { GoalExtend } from "./goal-coordination.ts";
import { ManagedAddress } from "./managed-context.ts";
import { SkillPackage, ModelProfile, WorkflowPolicy, REPLY_STYLE_VERSION } from "./skills.ts";
import { WorkflowProposeInput, WorkflowAdvanceInput, WorkflowCancelInput } from "./workflow.ts";
import { GoalControl, GoalCreate, PlanPredecessors, OrderMerge, OrderReconcileCost, OrderControl, OrderDispatch, OrderReassign, OrderReview } from "./goals.ts";
// 命令（m1-spec 5.3）。每条命令带 commandId（5.2），进入全局命令队列串行处理。
import { z } from "zod";
import { BuiltinSuggestionAction } from "./builtin-suggestion.ts";
import * as E from "./enums.ts";
import { AgentEvent } from "./driver.ts";
import { AccountQuotaSample } from "./account-quota.ts";
import { AgentTargetV8, validateAgentTarget } from "./agent-target.ts";
import {
  AgentSpend,
  BoardSnapshot,
  BudgetCap,
  CheckRunOn,
  DotBrain,
  InfoUsage,
  ModelPrice,
  ModelRef,
  Report,
  PlanStep,
  RuntimeBuiltin,
  RuntimeAntigravity,
  RuntimeClaude,
  RuntimeLaunch,
  RuntimeModelApi,
  RuntimeRemote,
  RuntimeStatus,
  ScheduleInput,
  WorkOrderRefs,
} from "./entities.ts";
import { Responsibility } from "./responsibility.ts";
import { posixAbsPath } from "./abs-path.ts";
import {
  HostKeyFingerprint,
  InheritEnvNames,
  MachineFacts,
  MachineIdentity,
  MachineLinkState,
  MachineName,
  MachineSettings,
  SshAlias,
  SshPort,
} from "./machine.ts";

const S = z.string();

function cmd<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ type: z.literal(type), payload });
}

export const PlanStepInput = PlanStep.partial({ status: true, agentIds: true, notes: true, dependsOn: true }).extend({
  id: S.optional(),
});

/** opendots-mcp 命令里写死的两个路径（m6-spec 4.9 第 2 点）：跑服务的 Node、小程序（找不到为 null）。 */
export const InstallLocation = z.object({ nodeExe: S, mcpShim: S.nullable() });
export type InstallLocation = z.infer<typeof InstallLocation>;

/** 待对方拍板的问题（m2-spec 3.2，D-58）：最多 10 条，每条 ≤ 500 字。 */
export const DecisionsNeeded = z.array(S.max(500)).max(10);
/** 要转交的原始报告（m2-spec 3.2）：turnId 省略时取这个 Agent 最近一份有汇报的轮次。 */
export const ForwardReportInput = z.object({ agentId: S, turnId: S.optional() });
export type ForwardReportInput = z.infer<typeof ForwardReportInput>;

/** 看门狗定时检查的规则（m1-spec 5.6、m2-spec 7.5）。按事件算的规则不经过 watchdog.fire。 */
export const WatchdogRule = z.enum([
  "running_silent",
  "stopping_timeout",
  "approval_waiting",
  "question_waiting",
  "drain_commands",
  "finishing_stuck",
  "idle_close",
  "model_patrol",
  "work_order_deadline",
  "work_order_unaccepted",
  // 里程碑 5（m5-spec 13.3）：定时任务到点（7.4）、预算周期翻过（6.6，objectId 为 platform）、令牌到期提醒（5.11）。
  "schedule_due",
  "budget_period",
  "api_token_expiring",
]);
export type WatchdogRule = z.infer<typeof WatchdogRule>;

/** Dot 的日、月花费上限的改动（m5-spec 6.4）：dot.create、dot.update 的 budget，不给的那一项不改。 */
export const DotBudgetPatch = z.object({ daily: BudgetCap.optional(), monthly: BudgetCap.optional() });
export type DotBudgetPatch = z.infer<typeof DotBudgetPatch>;

const scheduleSpecFields = {
  title: S.min(1).max(120),
  instruction: S.min(1).max(2000),
  schedule: ScheduleInput,
  timezone: S.optional(),
};
const ScheduleCatchUp = z.enum(["once", "skip"]);

/** 定时任务的内容（m5-spec 7.1、7.3）：schedule.create（直接建）、schedule.request 共用。timezone 不给用平台当时的时区，catchUp 不给是 once。 */
export const ScheduleSpecInput = z.object({ ...scheduleSpecFields, catchUp: ScheduleCatchUp.default("once") });
export type ScheduleSpecInput = z.infer<typeof ScheduleSpecInput>;

/**
 * 改定时任务的内容：schedule.update、批准申请时的 edits（schedule.create 带 fromRequestId）。都可以不给，不给的不改。
 * catchUp 不带默认值（审查 C-SCH-1）：zod 4 里 partial() 之后默认值还会补上，不写也成了 once，会把 skip 悄悄改回 once。
 */
export const ScheduleSpecPatch = z.object({ ...scheduleSpecFields, catchUp: ScheduleCatchUp }).partial();
export type ScheduleSpecPatch = z.infer<typeof ScheduleSpecPatch>;

/** 会话开始时由 DotRuntime 生成的内容（m1-spec 3.8、m2-spec 3.3、3.6、m3-spec 6.2）：换会话和压缩共用。 */
const NewSessionContent = z.object({
  skillSnapshot: z.array(SkillPackage).default([]),
  replyStyleVersion: z.number().int().nonnegative().default(REPLY_STYLE_VERSION),
  nonce: S,
  systemPrompt: S,
  tools: z.array(z.object({ name: S, description: S, parameters: z.unknown() })),
  /** 系统提示词里那份完整状态板的快照（m2-spec 3.3）。 */
  board: BoardSnapshot.nullable().default(null),
  /** 生成工具集时的版本（m2-spec 3.6）。 */
  toolsetVersion: z.number().int().positive().default(1),
  /**
   * 系统提示词里那一版用户档案的 rev（m3-spec 6.3）：同一个事务里把 profile_rev 不大于它的档案投递作废。
   * 还没有档案、或者旧版 runtime 提交的为 0。
   */
  profileRev: z.number().int().nonnegative().default(0),
});

/**
 * 压缩出来的新会话的一条消息（m3-spec 7.6、8.2）：按顺序就是新会话的第 0、1、2…条，序号由决策函数排。
 * 状态板快照一律为 null（完整状态板只在系统提示词里，D-182）。
 */
export const DotMessageInput = z.object({ role: S, message: z.unknown(), board: z.null() });
export type DotMessageInput = z.infer<typeof DotMessageInput>;

/** 记忆的标题、描述、理由、正文的字面上限（m3-spec 5.2）。可调的上限（settings.memory）由决策函数再按设置核对。 */
export const MEMORY_TITLE_MAX = 80;
export const MEMORY_DESCRIPTION_MAX = 200;
export const MEMORY_REASON_MAX = 200;
export const MEMORY_BODY_MAX = 20_000;
/** 一轮最多计多少条记忆的使用（m3-spec 4.6），再多的忽略。 */
export const MEMORY_USAGE_MAX_PER_TURN = 50;

const planDispatch = z.strictObject({
  priorChecks: PlanPredecessors.optional(),
  index: z.int().nonnegative().max(63),
  dispatch: z.strictObject({
    runtimeId: z.string().trim().min(1).max(256),
    runtimeVersion: z.strictObject({
      accountId: z.string().trim().min(1).max(256), updatedAt: z.string().min(1),
      defaultModel: z.string().trim().min(1).nullable(),
    }),
    reserveUsd: z.number().positive().optional(),
  }),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Internal owner decision only. Deliberately absent from generic HTTP/MCP/remote routes. */
export const GoalApprovePlan = planDispatch.extend({
  planId: z.uuid(), version: z.string().regex(/^[a-f0-9]{64}$/),
  expires: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  goal: GoalCreate,
  // Same immutable decision, one pin and at most one native check per listed member.
  companions: z.array(planDispatch).min(1).max(15).optional(),
});

export const CommandBody = z.discriminatedUnion("type", [
  cmd("goal.approve_plan", GoalApprovePlan),
  cmd("coordination.recheck", z.strictObject({
    workOrderId: z.string().min(1).max(256), revision: z.int().positive(), sourceSequence: z.int().positive(),
  })),
  cmd("goal.create", GoalCreate),
  cmd("goal.extend", GoalExtend),
  cmd("goal.control", GoalControl),
  cmd("work_order.review", OrderReview),
  cmd("work_order.control", OrderControl),
  cmd("work_order.merge", OrderMerge),
  cmd("work_order.reconcile_cost", OrderReconcileCost),
  cmd("work_order.dispatch", OrderDispatch),
  cmd("work_order.reassign", OrderReassign),
  cmd("catalog.ensure_builtin", z.object({})),
  cmd("skill.install", z.object({ package: SkillPackage })),
  cmd("skill.set_enabled", z.object({ id: S, enabled: z.boolean() })),
  cmd("model_profile.upsert", z.object({ profile: ModelProfile })),
  cmd("model_profile.delete", z.object({ id: S })),
  cmd("workflow.propose", WorkflowProposeInput),
  cmd("workflow.advance", WorkflowAdvanceInput),
  cmd("workflow.cancel", WorkflowCancelInput),
  // ---- 项目 ----
  cmd(
    "project.create",
    z.object({
      name: S,
      rootPath: S,
      description: S.default(""),
      docRules: z.array(S).optional(),
      copyIgnoredFiles: z.array(S).default([]),
      /** 由 server 在提交前探测（git rev-parse），网页不用填。 */
      isGitRepo: z.boolean().default(false),
      defaultBranch: S.default("main"),
      /**
       * 里程碑 7（m7-spec 2.4、12.2）：项目在哪台服务器上（Machine.id），默认 null 是本机。登记后不能改。
       * 远端的 rootPath 由 server 经助手 realpath 过，按 (machineId, rootPath) 判重。
       */
      machineId: S.min(1).nullable().default(null),
    }),
  ),
  cmd(
    "project.update",
    z.object({
      projectId: S,
      name: S.optional(),
      description: S.optional(),
      docRules: z.array(S).optional(),
      copyIgnoredFiles: z.array(S).optional(),
      defaultBranch: S.optional(),
    }),
  ),
  cmd(
    "command_config.propose",
    z.object({
      projectId: S,
      kind: E.CommandConfigKind,
      name: S,
      commandLine: S,
      timeoutSec: z.number().int().positive().optional(),
      /** 检查命令在哪些情况下跑（6.4），没给的项用默认值；初始化命令不能给。 */
      runOn: CheckRunOn.optional(),
      /** 取代哪一条（改命令要重新批准）。 */
      replaces: S.nullable().default(null),
    }),
  ),
  // ---- Dot ----
  cmd(
    "dot.create",
    z.object({
      skillIds: z.array(S).optional(),
      workflowPolicy: WorkflowPolicy.optional(),
      name: S,
      charter: S.default(""),
      responsibility: Responsibility.optional(),
      /** API 大脑必填；外部大脑必须为 null（m5-spec 2.1）。 */
      model: ModelRef.nullable(),
      projectIds: z.array(S).default([]),
      permissionCeiling: E.AgentPreset.default("workspace_write"),
      allowHostAgents: z.boolean().default(false),
      orchestrationGuide: S.nullable().default(null),
      /** 身份（m2-spec 2.4），建好后不能改。 */
      role: E.DotRole.default("specialist"),
      /** 模型巡检间隔（分钟），null 用设置里的（m2-spec 5.2）。 */
      patrolIntervalMin: z.number().nullable().default(null),
      /** 照总 Dot 的建议创建时，那条 dot_proposal 请求（m2-spec 3.2）。 */
      proposalRequestId: S.nullable().default(null),
      // ---- 里程碑 5（m5-spec 2.1、6.4） ----
      brain: DotBrain.default({ kind: "api" }),
      budget: DotBudgetPatch.optional(),
    }),
  ),
  cmd(
    "dot.update",
    z.object({
      skillIds: z.array(S).optional(),
      workflowPolicy: WorkflowPolicy.optional(),
      dotId: S,
      name: S.optional(),
      charter: S.optional(),
      responsibility: Responsibility.optional(),
      /** 外部大脑时改成 null（m5-spec 2.1）。 */
      model: ModelRef.nullable().optional(),
      projectIds: z.array(S).optional(),
      permissionCeiling: E.AgentPreset.optional(),
      allowHostAgents: z.boolean().optional(),
      /** 里程碑 7（m7-spec 11.1）：这个 Dot 能在哪几台服务器上派电脑任务。只有你在网页上能改（外部程序的令牌不行）。 */
      hostMachineIds: z.array(S).max(100).optional(),
      orchestrationGuide: S.nullable().optional(),
      patrolIntervalMin: z.number().nullable().optional(),
      /** 身份不能改（m2-spec 2.4）：带了就拒绝。留在结构里是为了给出明确的拒绝理由。 */
      role: E.DotRole.optional(),
      // ---- 里程碑 5（m5-spec 2.1、6.4）：改 brain 在下一次空闲时走接替；budget 只有你能改。 ----
      brain: DotBrain.optional(),
      budget: DotBudgetPatch.optional(),
    }),
  ),
  cmd(
    "dot.propose",
    z.object({ dotId: S, name: S.min(1), charter: S, projectIds: z.array(S).default([]), reason: S.min(1) }),
  ),
  cmd(
    "dot.pause",
    z.object({
      dotId: S,
      reason: E.DotPauseReason.default("user"),
      dotTurnId: S.nullable().default(null),
      /** 里程碑 5（m5-spec 6.5）：因花费上限暂停的周期，"2026-11-19" 或 "2026-11"。 */
      period: S.nullable().optional(),
      /** 里程碑 5（m5-spec 2.14）：额度用完（account_limit）时到点自动恢复的时间。 */
      resumesAt: S.nullable().optional(),
      /** 里程碑 5 A 块补充（m5-spec 2.9）：builtin_tool 时被调用的自带工具的类型（写进通知），别的原因不看。 */
      builtinTool: S.nullable().optional(),
      /**
       * A 块收尾（m5-spec 2.16、3.3）：builtin_tool 是按采样边界推断出来的（没有条目，Codex 的 unseen_tool）。
       * 分不清是自带工具真跑了还是模型调了不存在的工具，通知照实写。别的原因不看。
       */
      builtinInferred: z.boolean().optional(),
    }),
  ),
  /** 里程碑 5（m5-spec 6.6）：overCap 是放行，这个周期里不再按这种上限挡。 */
  cmd("dot.archive", z.object({ dotId: S, confirm: z.literal(true) })),
  cmd("dot.resume", z.object({ dotId: S, overCap: z.enum(["daily", "monthly"]).optional() })),
  cmd("dot.retry", z.object({ dotId: S })),
  cmd("dot.session.start_new", z.object({ dotId: S })),
  cmd(
    "dot.session.rotated",
    z.object({
      dotId: S,
      oldSessionId: S.nullable(),
      /** DotRuntime 生成的新会话内容（3.8、3.9）。profileRev 是里程碑 3 加的（m3-spec 8.2）。 */
      newSession: NewSessionContent,
    }),
  ),
  cmd("dot.message.send", z.strictObject({ dotId: S, text: S.min(1), managed: ManagedAddress.optional() })),
  cmd(
    "dot.message.append",
    z.object({
      replyStyleVersion: z.number().int().nonnegative().optional(),
      dotId: S,
      sessionId: S,
      ordinal: z.number().int().nonnegative(),
      role: S,
      message: z.unknown(),
      deliveryIds: z.array(S).default([]),
      /** 这条消息里带的状态板快照（m2-spec 3.3）。 */
      board: BoardSnapshot.optional(),
      /** 一条命令里就标好"不进入之后的请求"（m3-spec 7.5）：只有 runtime 发的影子消息用。 */
      excluded: z.boolean().default(false),
      /** 里程碑 5（m5-spec 2.12、13.1）：这条是哪次压缩之后的补发。 */
      reseedFor: S.nullable().optional(),
    }),
  ),
  // ---- 外部大脑的会话（m5-spec 2.2、2.11、13.1），平台内部 ----
  cmd(
    "dot.session.bind",
    z.object({
      dotId: S,
      sessionId: S,
      nativeThreadId: S.nullable().optional(),
      pending: z.boolean().optional(),
      /** 只能比现在的大，否则拒绝。 */
      brainGeneration: z.number().int().nonnegative().optional(),
      /**
       * 里程碑 5 A 块补充（m5-spec 2.11）：对方内置提示词和工具定义的固定开销，本会话第一条真实读数减去当时的估算。
       * 落库是为了重启后估算照样用它；只记第一次，已经有了的不改。
       */
      baseOverheadTokens: z.number().int().nonnegative().optional(),
    }),
  ),
  cmd(
    "dot.session.quota",
    z.object({
      dotId: S,
      sessionId: S,
      brainGeneration: z.number().int().nonnegative(),
      usedPercent: z.number().finite().nonnegative().nullable(),
      resetsAt: S.nullable(),
      raw: AccountQuotaSample.nullable().optional(),
    }),
  ),
  cmd(
    "dot.session.usage",
    z.object({
      dotId: S,
      sessionId: S,
      contextTokens: z.number().int().nonnegative(),
      quality: z.enum(["exact", "estimate"]),
      window: z.number().int().positive().nullable().default(null),
      autoCompactLimit: z.number().int().positive().nullable().default(null),
    }),
  ),
  /**
   * 里程碑 5 A 块补充（m5-spec 2.14）：额度用完（account_limit）暂停的 Dot 到了 pausedUntil。只由平台的定时器提交（actor=timer），
   * 编号 ids.dotLimitResume；Dot 还停在同一次额度暂停里才恢复，否则什么都不做。
   */
  cmd("dot.limit_resume_due", z.object({ dotId: S, pausedUntil: S })),
  cmd("dot.message.exclude", z.object({ dotId: S, sessionId: S, ordinal: z.number().int().nonnegative() })),
  cmd(
    "dot.turn.record",
    z.object({
      managedDeliveryId: S.optional(),
      managedReply: S.optional(),
      managedTaskSource: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      managedSummaryVersion: z.int().nonnegative().optional(),
      managedSummarySource: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      dotId: S,
      sessionId: S,
      dotTurnId: S,
      phase: z.enum(["start", "end"]),
      inputTokens: z.number().int().nullable().default(null),
      outputTokens: z.number().int().nullable().default(null),
      cacheReadTokens: z.number().int().nullable().default(null),
      cacheWriteTokens: z.number().int().nullable().default(null),
      costUsd: z.number().nullable().default(null),
      toolCalls: z.number().int().default(0),
      modelRequests: z.number().int().default(0),
      contextTokens: z.number().int().nullable().default(null),
      contextWindow: z.number().int().nullable().default(null),
      /** 结束时的错误：retry_exhausted → error；context_overflow 在里程碑 3 起改走紧急压缩（m3-spec 8.2，D 块）。 */
      errorKind: z.enum(["retry_exhausted", "context_overflow", "aborted", "other"]).nullable().default(null),
      errorMessage: S.nullable().default(null),
      /** 这一轮的用途（m3-spec 7.11、7.14）：不是 batch 的，start 不改状态，end 不改状态、不发通知。 */
      purpose: E.DotTurnPurpose.default("batch"),
      /** 里程碑 5（m5-spec 2.15、6.1）：花费来源。不给（API 大脑的旧调用）为 null。 */
      costSource: E.CostSource.nullable().optional(),
    }),
  ),
  cmd(
    "dot.ask_user",
    z.object({ dotId: S, question: S, options: z.array(S).default([]), workOrderId: S.nullable().default(null) }),
  ),
  cmd(
    "dot.mail.send",
    z.object({
      dotId: S,
      toDotId: S,
      kind: E.DotMailKind,
      title: S.min(1).max(200),
      body: S.max(8000),
      workOrderId: S.nullable().default(null),
      decisionsNeeded: DecisionsNeeded.default([]),
      refs: WorkOrderRefs.prefault({}),
      forwardReports: z.array(ForwardReportInput).default([]),
      replyToMailId: S.nullable().default(null),
    }),
  ),
  // ---- 任务单 ----
  cmd(
    "work_order.open",
    z.object({
      dotId: S,
      title: S,
      description: S.default(""),
      plan: z.array(PlanStepInput).default([]),
      /** 把交给它、还没挂任务单的 Agent 挂到这张新单上（m2-spec 6.3）。 */
      adoptAgentIds: z.array(S).default([]),
      /** 里程碑 5（m5-spec 6.7）：花费预算。专员只能设或调低。 */
      budgetUsd: z.number().min(0.01).nullable().optional(),
    }),
  ),
  cmd(
    "work_order.create",
    z.object({
      /** 下单的总 Dot。 */
      dotId: S,
      /** 办理的专业 Dot。 */
      toDotId: S,
      title: S.min(1).max(200),
      description: S.max(20_000),
      acceptanceCriteria: S,
      decisionsNeeded: DecisionsNeeded.default([]),
      refs: WorkOrderRefs.prefault({}),
      /** 带时区的时间，存成 UTC 的 toISOString()（m2-spec 2.4）。 */
      deadline: S.nullable().default(null),
      dedupeKey: S.nullable().default(null),
      basedOnWorkOrderId: S.nullable().default(null),
      /** 里程碑 5（m5-spec 6.7）：花费预算。 */
      budgetUsd: z.number().min(0.01).nullable().optional(),
    }),
  ),
  /** 里程碑 5（m5-spec 6.7）：你设任务单的花费预算，能调高能调低；null 清掉。 */
  cmd("work_order.set_budget", z.object({ workOrderId: S, costUsd: z.number().min(0.01).nullable() })),
  cmd(
    "work_order.update",
    z.object({
      dotId: S,
      workOrderId: S,
      status: z.enum(["working", "input_required", "completed", "partially_completed", "failed", "rejected"]).optional(),
      progress: S.optional(),
      inputRequired: S.optional(),
      result: S.optional(),
      // ---- 里程碑 2（m2-spec 3.2）：都是可选的，旧会话按旧结构调用照样能过。 ----
      rejectReason: S.optional(),
      /** 受阻但不需要拍板的原因；写 null 清掉（D-102）。 */
      blockedReason: S.nullable().optional(),
      decisionsNeeded: DecisionsNeeded.optional(),
      refs: WorkOrderRefs.optional(),
      forwardReports: z.array(ForwardReportInput).optional(),
    }),
  ),
  cmd(
    "work_order.cancel",
    z.object({
      workOrderId: S,
      reason: S.default(""),
      /** 谁取消（m2-spec 3.2）。HTTP 路由固定为 user；actor=dot 时必须是 dot。 */
      by: z.enum(["user", "dot"]).default("user"),
      /** by=dot 时是下单的总 Dot（也就是调用方）。 */
      dotId: S.nullable().default(null),
    }),
  ),
  cmd("plan.update", z.object({ dotId: S, workOrderId: S, steps: z.array(PlanStepInput) })),
  // ---- 工作区和合并 ----
  cmd(
    "workspace.request",
    z.object({
      dotId: S,
      projectId: S,
      kind: z.enum(["worktree", "existing_dir", "project_root"]),
      /** worktree 的起点分支（D-93）。 */
      baseRef: S.nullable().default(null),
      shortName: S.nullable().default(null),
      workOrderId: S.nullable().default(null),
      /** existing_dir 的目录。 */
      path: S.nullable().default(null),
      reason: S.default(""),
    }),
  ),
  cmd(
    "workspace.create",
    z.object({ projectId: S, baseRef: S.nullable().default(null), shortName: S.nullable().default(null) }),
  ),
  cmd("workspace.remove", z.object({ workspaceId: S })),
  cmd("workspace.reinit", z.object({ workspaceId: S })),
  cmd(
    "branch.merge",
    z.object({ dotId: S, projectId: S, sourceBranch: S, targetBranch: S.nullable().default(null), workOrderId: S.nullable().default(null) }),
  ),
  /**
   * "不跑检查直接合并"（m4-spec 第 10 节）：没有沙箱、合并前的检查跑不了、停在 blocked 的合并（checkSkip=awaiting_user），
   * 你确认后从头再合并一次，这次不跑检查。只有你能发，Dot 不能代你点。
   */
  cmd("branch.merge.skip_checks", z.object({ mergeId: S })),
  // ---- Agent ----
  cmd(
    "agent.spawn",
    z.object({
      workflowId: S.optional(),
      workflowOperationId: S.optional(),
      dotId: S,
      workOrderId: S.nullable().default(null),
      workspaceId: S.min(1).optional(),
      /** 里程碑 7（m7-spec 11.1）：host 目标可以带 machineId（工具集 V8 的 agent_spawn、网页的派活表单）。 */
      target: AgentTargetV8.optional(),
      title: S,
      brief: S,
      preset: E.AgentPreset,
      network: z.boolean().default(false),
      model: S.nullable().default(null),
      reasoningEffort: S.nullable().default(null),
      changeScope: z.array(S).nullable().default(null),
      allowSharedWrite: z.boolean().default(false),
      dedupeKey: S.nullable().default(null),
      /** 外部智能体条目（m4-spec 8.1、13.1）。不给用设置里的默认条目（settings.agents.defaultRuntime）。 */
      runtimeId: S.optional(),
      /** 按名字选条目（工具集第 4 版 agent_spawn 的 agent 参数，m4-spec 8.1）。和 runtimeId 只给一个。 */
      runtimeName: S.optional(),
    }).superRefine(validateAgentTarget),
  ),
  cmd(
    "agent.message.send",
    z.object({ agentId: S, text: S.min(1), mode: E.SendMode.default("queue"), from: z.enum(["dot", "user"]), workflowId: S.optional(), workflowOperationId: S.optional() }),
  ),
  cmd("agent.interrupt", z.object({ agentId: S })),
  cmd("agent.stop", z.object({ agentId: S, by: z.enum(["user", "dot"]), reason: S.default("") })),
  cmd("agent.reopen", z.object({ agentId: S })),
  cmd(
    "agent.create",
    z.object({
      workspaceId: S.min(1).optional(),
      /** 里程碑 7（m7-spec 11.1）：host 目标可以带 machineId（工具集 V8 的 agent_spawn、网页的派活表单）。 */
      target: AgentTargetV8.optional(),
      title: S,
      brief: S,
      preset: E.AgentPreset,
      network: z.boolean().default(false),
      model: S.nullable().default(null),
      reasoningEffort: S.nullable().default(null),
      changeScope: z.array(S).nullable().default(null),
      allowSharedWrite: z.boolean().default(false),
      /** 外部智能体条目（m4-spec 11.2 的派 Agent 表单）。不给用设置里的默认条目。 */
      runtimeId: S.optional(),
    }).superRefine(validateAgentTarget),
  ),
  cmd(
    "agent.handover",
    z.object({ agentId: S, dotId: S, workOrderId: S.nullable().default(null), note: S.nullable().default(null) }),
  ),
  cmd("agent.archive", z.object({ agentId: S })),
  cmd("agent.environment.clean", z.object({ agentId: S })),
  cmd(
    "agent.event.ingest",
    z.object({ agentId: S, generation: z.number().int(), seq: z.number().int(), at: S, event: AgentEvent }),
  ),
  cmd(
    "agent.report.submit",
    z.object({ agentId: S, generation: z.number().int(), report: Report, fullTextFile: S.nullable().default(null) }),
  ),
  // ---- 请求和通知 ----
  cmd("approval_review.claim", z.object({ requestId: S, requestHash: S, policyHash: S })),
  cmd(
    "request.respond",
    z.object({
      requestId: S,
      by: z.enum(["user", "dot"]),
      /** 审批：选项编号；提问：答案；平台请求：approve / reject（+ 可选的说明）。 */
      optionId: S.nullable().default(null),
      text: S.nullable().default(null),
      /**
       * 一次问几个问题的提问（m4-spec 5.7）：按 q0～q3 编号分别给的回答，网页按问题一组一组地发。
       * 不给的，核心从 text 里按"q0: …"一行一个拆开；只有一个问题的照旧只看 text、optionId。
       */
      answers: z.partialRecord(z.enum(["q0", "q1", "q2", "q3"]), S).optional(),
    }),
  ),
  cmd("builtin.suggest", z.object({ agentId: S, generation: z.number().int(), title: S.trim().min(1).max(200), reason: S.trim().min(1).max(4000), action: BuiltinSuggestionAction })),
  cmd("request.cancel", z.object({ requestId: S, dotId: S })),
  cmd("notification.read", z.object({ notificationId: S })),
  // ---- 信息搜集（m2-spec 第 4 节） ----
  cmd(
    "info.start",
    z.object({
      dotId: S,
      mode: E.InfoMode,
      question: S.min(1),
      /** 只有专业 Dot、只在 local 模式；为空取它绑定项目的项目目录工作区。 */
      workspaceIds: z.array(S).default([]),
      /** local 模式：在范围里再限定的路径或 glob。 */
      paths: z.array(S).default([]),
      workOrderId: S.nullable().default(null),
      dedupeKey: S.nullable().default(null),
    }),
  ),
  /** 运行器每次模型请求之后提交，带累计的用量（actor=runtime）。 */
  cmd("info.usage", z.object({ infoTaskId: S, usage: InfoUsage })),
  cmd("info.stop", z.object({ infoTaskId: S })),
  // ---- 记忆和用户档案（m3-spec 8.2） ----
  cmd(
    "memory.create",
    z.object({
      /** 记忆属于哪个 Dot。Dot 只能写自己的（callerDot）；你能给任何 Dot 新建。 */
      dotId: S,
      type: E.MemoryType,
      title: S,
      description: S,
      body: S,
      origin: E.MemoryOrigin.default("self"),
      originRef: S.nullable().default(null),
      /** 一行。Dot 写的必填；你在网页上写时可以不填。 */
      reason: S.default(""),
      /** 由路由或工具固定，不信负载（m3-spec 8.2）。 */
      by: E.MemoryAuthor,
    }),
  ),
  cmd(
    "memory.update",
    z.object({
      memoryId: S,
      /** 你打开时看到的版本，和当前 rev 不等返回 conflict。user 必须带。 */
      baseRev: z.number().int().positive().optional(),
      type: E.MemoryType.optional(),
      title: S.optional(),
      description: S.optional(),
      /** 整段替换。 */
      body: S.optional(),
      origin: E.MemoryOrigin.optional(),
      originRef: S.nullable().optional(),
      reason: S.default(""),
      by: E.MemoryAuthor,
    }),
  ),
  cmd(
    "memory.delete",
    z.object({ memoryId: S, baseRev: z.number().int().positive().optional(), reason: S.default(""), by: E.MemoryAuthor }),
  ),
  /** 一键撤销（m3-spec 3.6）：只许你发。baseRev 是那条记忆（或档案）当前的版本。 */
  cmd("memory.revert", z.object({ writeId: S, baseRev: z.number().int().nonnegative(), reason: S.optional() })),
  /** 一轮结束时的使用次数（m3-spec 4.6），actor=runtime，命令编号 ids.memoryUsage。 */
  cmd("memory.usage", z.object({ dotId: S, memoryIds: z.array(S), at: S })),
  cmd(
    "user_profile.update",
    z.object({
      /** 整份新档案（原地改写）。 */
      body: S,
      /** user 带：你打开时看到的版本，不对返回 conflict。 */
      baseRev: z.number().int().nonnegative().optional(),
      reason: S.default(""),
      by: E.MemoryAuthor,
    }),
  ),
  // ---- 压缩（m3-spec 7.2、8.2） ----
  cmd(
    "dot.compact",
    z.object({
      dotId: S,
      trigger: E.CompactionTrigger,
      resume: z.boolean().default(false),
      /** runtime 填发起时的估算和窗口；你手动发的由路由固定为 null。 */
      tokensEstimate: z.number().int().nonnegative().nullable().default(null),
      contextWindow: z.number().int().nonnegative().nullable().default(null),
    }),
  ),
  cmd(
    "dot.compaction.update",
    z.object({
      compactionId: S,
      /** 只能往前走。 */
      status: z.enum(["saving_memory", "summarizing", "swapping"]),
      memoryFlush: E.MemoryFlushResult.optional(),
      flushFromOrdinal: z.number().int().nonnegative().nullable().optional(),
      method: E.CompactionMethod.optional(),
      summary: S.optional(),
      /** 序列化的摘要覆盖的最早时间（DotCompaction.coveredFrom），和摘要一起写。 */
      coveredFrom: z.string().nullable().optional(),
      tokensBefore: z.number().int().nonnegative().optional(),
      turnIds: z.array(S).optional(),
    }),
  ),
  cmd(
    "dot.session.compacted",
    z.object({
      compactionId: S,
      /** 新会话的内容。信封标记沿用旧会话的（m3-spec 7.2），所以不带 nonce；contextTokens 是平台的估算。 */
      newSession: NewSessionContent.omit({ nonce: true }).extend({ contextTokens: z.number().int().nonnegative() }),
      /** 前 seedCount 条是种子，其余是复制的原文。 */
      messages: z.array(DotMessageInput),
      seedCount: z.number().int().nonnegative(),
      cutOrdinal: z.number().int().nonnegative().nullable(),
    }),
  ),
  cmd("dot.compaction.fail", z.object({ compactionId: S, error: S, toContextFull: z.boolean().default(false) })),
  /**
   * 里程碑 5（m5-spec 13.1）：外部大脑自己压缩了。建一条 DotCompaction（trigger emergency、method native、by brain、
   * memoryFlush skipped）。
   */
  cmd(
    "dot.compaction.native_completed",
    z.object({
      dotId: S,
      sessionId: S,
      preTokens: z.number().int().nonnegative().nullable().default(null),
      postTokensEstimate: z.number().int().nonnegative().nullable().default(null),
    }),
  ),
  // ---- 执行器、进程、看门狗、定时器 ----
  cmd(
    "effect.result",
    z.object({
      effectId: S,
      effectType: S,
      outcome: z.enum(["succeeded", "failed", "cancelled"]),
      result: z.unknown().nullable().default(null),
      error: S.nullable().default(null),
    }),
  ),
  cmd(
    "process.started",
    z.object({
      processId: S,
      ownerKind: E.ProcessOwnerKind,
      ownerId: S,
      agentId: S.nullable(),
      generation: z.number().int(),
      pid: z.number().int(),
      startedAtOs: S,
      commandLine: S,
      container: S,
      /** 里程碑 7（m7-spec 12.3、4.2）：进程在哪台服务器上；null 是本机。远端的 container 是 remote:<机器编号>:...。 */
      machineId: S.nullable().default(null),
    }),
  ),
  cmd(
    "process.exited",
    z.object({
      processId: S,
      exitCode: z.number().int().nullable(),
      signal: S.nullable().default(null),
      /** 平台主动结束时，执行器带上原因（4.5）。 */
      terminateReason: E.TerminateReason.nullable().default(null),
    }),
  ),
  cmd(
    "watchdog.fire",
    z.object({
      rule: WatchdogRule,
      objectId: S,
      version: z.number().int(),
      repeat: z.number().int().nullable().default(null),
      /** 看门狗带进来的内存数据（m2-spec 5.2）：Agent 最后一次动静的时间。命令编号不含它。 */
      extra: z.object({ activity: z.record(S, S) }).optional(),
    }),
  ),
  cmd("limit.resume_due", z.object({ agentId: S, sinceSequence: z.number().int() })),
  // ---- 花费（m5-spec 6.2） ----
  /** actor=runtime，编号 ids.spendRecord(turnId, seq)。记的是这一轮的累计值，替换不累加；seq 不比已有的大就忽略。 */
  cmd("agent.spend.record", z.object({ agentId: S, turnId: S, spend: AgentSpend })),
  // ---- 定时任务（m5-spec 7.3） ----
  /** Dot 的工具 schedule_request 的 create：建一条 schedule_request 请求。dotId 一律取调用方。 */
  cmd("schedule.request", ScheduleSpecInput.extend({ dotId: S, reason: S.min(1) })),
  /** Dot 撤销自己建、指令也是自己写的任务，或者自己的申请。scheduleId、requestId 给一个。 */
  cmd("schedule.cancel", z.object({ dotId: S, scheduleId: S.optional(), requestId: S.optional(), reason: S.min(1) })),
  /**
   * 你直接建（dotId 加内容），或者带 fromRequestId 批准（可带 edits，改了指令的 author 变成 user）。
   */
  cmd(
    "schedule.create",
    z.union([z.object({ fromRequestId: S, edits: ScheduleSpecPatch.optional() }), ScheduleSpecInput.extend({ dotId: S })]),
  ),
  cmd("schedule.update", ScheduleSpecPatch.extend({ scheduleId: S })),
  cmd("schedule.pause", z.object({ scheduleId: S })),
  cmd("schedule.resume", z.object({ scheduleId: S })),
  cmd("schedule.delete", z.object({ scheduleId: S })),
  // ---- 外部程序令牌（m5-spec 5.1～5.3、5.11）。create、update、revoke 只有你在网页上能做 ----
  cmd(
    "api_token.create",
    z.object({ name: S.min(1).max(60), scope: E.ApiTokenScope, expiresAt: S.nullable().default(null) }),
  ),
  cmd("api_token.update", z.object({ tokenId: S, name: S.min(1).max(60).optional() })),
  cmd("api_token.revoke", z.object({ tokenId: S })),
  /** HTTP 层核对配对码之后提交（actor=client，编号 ids.apiTokenClaim(tokenId)）。 */
  cmd("api_token.claim", z.object({ tokenId: S, tokenHash: S.regex(/^[0-9a-f]{64}$/) })),
  // ---- 密钥库（m5-spec 第 9 节），平台内部，不进 HTTP 的命令路由 ----
  /** 轮换：带新 keyId 和每个密钥的新密文；密钥名的集合必须和库里一模一样。 */
  cmd(
    "vault.rekey",
    z.object({
      keyId: S,
      mode: E.VaultMode,
      secrets: z.array(z.object({ name: S, ciphertext: S, nonce: S })),
    }),
  ),
  /** 忘了口令：放弃所有密钥，换新的 keyId 和模式。 */
  cmd("vault.reset", z.object({ keyId: S, mode: E.VaultMode })),
  /** 记下（或补记）模式和 keyId，reason 见 VaultState。 */
  cmd("vault.record", z.object({ keyId: S.nullable(), mode: E.VaultMode, reason: S })),
  cmd("vault.unlocked", z.object({ failedAttempts: z.number().int().nonnegative() })),
  /** 已解锁时验现在的口令（改口令、切回默认、轮换）连错满 5 次（9.10）：马上发系统通知。锁定时的随 vault.unlocked 发。 */
  cmd("vault.passphrase_failures", z.object({ failedAttempts: z.number().int().positive() })),
  // ---- 数据目录（m5-spec 第 10 节），平台内部 ----
  /**
   * 第一次记下数据目录（from 为 null）；搬家后（from 是旧目录，带 moveId）；旧目录删了（deletedMoveId）。
   * 搬家后的善后（m5-spec 10.5 第 4、7 点）由平台在提交之前做完，结果随这条命令带进来（E 块加的两项，老写法照样认）：
   * repairFailures 是 git worktree repair 没修好的工作区（标"有问题"、发 workspace_repair_failed）；
   * reinstallRuntimeIds 是用 uv 装在数据目录里、要重新安装的条目（发 runtime_reinstall_needed）。
   */
  cmd(
    "data_dir.record",
    z.object({
      path: S,
      from: S.nullable().default(null),
      moveId: S.nullable().default(null),
      deletedMoveId: S.nullable().default(null),
      repairFailures: z.array(z.object({ workspaceId: S, message: S })).default([]),
      reinstallRuntimeIds: z.array(S).default([]),
    }),
  ),
  // ---- 换了安装位置（m6-spec 4.9 第 2 点），平台内部 ----
  /**
   * 服务启动时核对 <配置目录>/install.json：opendots-mcp 命令里写死的两个路径（Node、小程序）和这次的不一样、
   * 而且有生效的外部程序令牌时提交，发一条收件箱通知（链到令牌页）。previous 为 null 是位置不明：没有 install.json
   * （比如里程碑 5 时领的令牌），不知道你加的命令是不是这次的。commandId 由平台按上次的记录拼，同一次变化重复提交只算一次。
   */
  cmd("install.moved", z.object({ previous: InstallLocation.nullable(), current: InstallLocation })),
  // ---- 登录时自启改了指向（m6-spec 6.5），平台内部 ----
  /**
   * 服务启动时（不是 --autostart 启动、hello 不带 firstRun）查到自启指向一个已经不在的 exe（moved），请托盘 repoint 到这一份、
   * 做成了以后提交，收件箱发一条通知"自启已改成指向 <新路径>"（托盘另弹一条气泡）。from 是原来指向的 exe，to 是这一份的 exe。
   * commandId 每次改指向都不一样（改完状态就不是 moved 了，不会重复提交）。
   */
  cmd("autostart.repointed", z.object({ from: S, to: S })),
  // ---- 全局暂停（m6-spec 4.7）：只有你能发（网页会话、托盘），外部程序令牌不能（HTTP 回 403，决策函数也不认） ----
  /**
   * 暂停所有工作：一个决策函数一次提交（没暂停的 Dot 设成 platform 暂停、正在跑的 Agent 打断、正在跑的信息搜集停下、记标记）。
   * via 是从哪里点的：HTTP 路由固定成 web，托盘经控制通道提交的是 tray。已经暂停着的再发一次不改标记。
   */
  cmd("platform.pause", z.object({ via: E.PlatformPauseVia.default("web") })),
  /** 继续：只恢复因 platform 暂停的 Dot，清掉标记；被打断的 Agent 不自动续跑，停下的信息搜集不重跑。 */
  cmd("platform.resume", z.object({ via: E.PlatformPauseVia.default("web") })),
  cmd("account.limit_expired", z.object({ accountId: S, limitedUntil: S })),
  cmd(
    "runtime.reconcile",
    z.object({
      startedAt: S,
      /** 第 1 步清理掉的残留进程（5.8）。 */
      cleanedProcessIds: z.array(S).default([]),
      /** 全新的数据目录第一次启动：照样对账，但不发"已重启"的通知。 */
      firstStart: z.boolean().default(false),
    }),
  ),
  // ---- 外部智能体条目（m4-spec 13.1） ----
  /** 只能建注册表来的、本地命令的（内置的由 runtime.ensure_builtin 补齐）；名字唯一。新建的一律停用，装好、检测通过后由你启用。 */
  cmd(
    "runtime.create",
    z.object({
      kind: z.enum(["claude", "acp", "antigravity"]),
      source: z.enum(["registry", "local"]),
      name: S,
      defaultModel: S.nullable().default(null),
      launch: RuntimeLaunch.nullable().default(null),
      modelApi: RuntimeModelApi.nullable().default(null),
      claude: RuntimeClaude.nullable().default(null),
      antigravity: RuntimeAntigravity.nullable().default(null),
      /** 里程碑 5（m5-spec 6.1）：可选的单价，填了就优先用它（代理按它算 proxy_estimate，priceRef 是条目编号）。 */
      price: ModelPrice.nullable().optional(),
    }),
  ),
  /**
   * 改名字、启用开关、默认模型、启动命令（含按档位的设置）、认证、模型接口、单价。不给的字段不改。
   * 改了启用开关、启动命令、认证、模型接口的附带重新检测；改 Claude 认证方式时有未归档的 Agent 用这个条目就拒绝（m4-spec 5.3）。
   */
  cmd(
    "runtime.update",
    z.object({
      runtimeId: S,
      name: S.optional(),
      enabled: z.boolean().optional(),
      defaultModel: S.nullable().optional(),
      launch: RuntimeLaunch.nullable().optional(),
      modelApi: RuntimeModelApi.nullable().optional(),
      claude: RuntimeClaude.nullable().optional(),
      /** 内置轻量助手设置（D-356、D-361）：只有 kind=builtin 的条目能设，改了重新检测。 */
      builtin: RuntimeBuiltin.nullable().optional(),
      antigravity: RuntimeAntigravity.nullable().optional(),
      /** 里程碑 5（m5-spec 6.1）：单价，null 清掉（回到按目录查）。改单价不重新检测。 */
      price: ModelPrice.nullable().optional(),
      /**
       * 里程碑 7（m7-spec 8.1）：服务器上的条目（source=machine）的设置：程序路径、配置目录、Claude 的"读服务器上的用户设置"。
       * 只有服务器上的条目能设，本机条目给了就拒绝。改了重新检测。
       */
      remote: RuntimeRemote.optional(),
    }),
  ),
  /** 内置的不能删；有任何 Agent 在用时拒绝，已归档的也算（m4-spec 2.3）。 */
  cmd("runtime.delete", z.object({ runtimeId: S })),
  /** 重新检测（你点按钮，或者平台在开会话失败时，m4-spec 7.1）。效果执行器做检测，结果走 runtime.probe_result。 */
  cmd("runtime.probe", z.object({ runtimeId: S })),
  /**
   * 安装（Claude 的 SDK、dsh、注册表的包，m4-spec 4.7、5.2）：你在网页上点按钮，效果执行器跑，结果走 runtime.install_result，接着检测。
   * 注册表的二进制包没有 sha256 的，要你确认一次（D-271）：confirmNoChecksum。
   */
  cmd("runtime.install", z.object({ runtimeId: S, confirmNoChecksum: z.boolean().default(false) })),
  /** 平台启动时补齐三个内置条目，已经有的不动（m4-spec 13.1）。 */
  cmd("runtime.ensure_builtin", z.object({})),
  /**
   * 检测结果（m4-spec 第 7 节）。版本提示照 7.2 按条目和版本去重。
   * reason=upstream_auth：代理记下了上游的 401、403（m4-spec 9.2 第 7 条），API 密钥模式的条目标为 needs_auth。
   */
  cmd(
    "runtime.probe_result",
    z.object({ runtimeId: S, status: RuntimeStatus, reason: z.enum(["probe", "upstream_auth"]).default("probe") }),
  ),
  /** 安装结果（m4-spec 4.7、5.2）。成功并且给了 launch 的，条目的启动命令换成装好的入口。 */
  cmd(
    "runtime.install_result",
    z.object({
      runtimeId: S,
      ok: z.boolean(),
      /** 失败时的原文（npm 的输出等），网页上显示。 */
      message: S.nullable().default(null),
      launch: RuntimeLaunch.nullable().default(null),
    }),
  ),
  // ---- 里程碑 7：SSH 服务器（m7-spec 12.2） ----
  // 除了最后四条平台内部的，全部只有你能发（放进 USER_ONLY_COMMANDS，不进 CLIENT_COMMAND_SCOPE，管理员令牌也发不了，D-352）。
  /**
   * 登记机器（2.1）：名字登记后不能改，"Codex@<名字>""Claude@<名字>"不能和已有条目名撞（8.1）；必须勾"只有我一个人用"。
   * 第一次 machine.create 时 core 生成实例编号，同一批事件里带一条 remote.instance_created（3.4）。
   */
  cmd(
    "machine.create",
    z.object({
      name: MachineName,
      sshAlias: SshAlias,
      port: SshPort.nullable().default(null),
      singleUserAck: z.literal(true),
      settings: MachineSettings.extend({ inheritEnv: InheritEnvNames.default([]) }).prefault({}),
    }),
  ),
  /** 改 ssh 别名、端口、启用开关、机器设置；不给的不改。名字不能改（D-347）。settings 里给的那几组整组替换。 */
  cmd(
    "machine.update",
    z.object({
      machineId: S,
      sshAlias: SshAlias.optional(),
      port: SshPort.nullable().optional(),
      enabled: z.boolean().optional(),
      settings: z
        .object({
          // 更新只替换提供的组。先移除创建时的默认值，避免 Zod 把省略的组补成空对象或 1。
          paths: MachineSettings.shape.paths.unwrap().optional(),
          proxy: MachineSettings.shape.proxy.unwrap().optional(),
          inheritEnv: InheritEnvNames.optional(),
          maxConcurrentHostAgents: MachineSettings.shape.maxConcurrentHostAgents.unwrap().optional(),
        })
        .optional(),
    }),
  ),
  /** 删机器（4.5 末）：这台机器上有 running 的进程记录就拒绝。服务器上的 clients/<实例编号>/ 不删（第 20 节第 9 题）。 */
  cmd("machine.delete", z.object({ machineId: S })),
  /** 把 pendingHostKeys 转成 hostKeys（2.2）。fingerprints 是你确认时看到的那几行，和 pendingHostKeys 对不上就拒绝。 */
  cmd("machine.confirm_host_key", z.object({ machineId: S, fingerprints: z.array(HostKeyFingerprint).min(1) })),
  /** 把 pendingIdentity 转成 identity（3.5）。identity 是你确认时看到的新身份，和 pendingIdentity 对不上就拒绝。 */
  cmd("machine.confirm_identity", z.object({ machineId: S, identity: MachineIdentity })),
  /** 手动连接（重置退避，4.7）、断开。 */
  cmd("machine.connect", z.object({ machineId: S })),
  cmd("machine.disconnect", z.object({ machineId: S })),
  /**
   * 放弃这台机器上的进程（4.5）：processIds 是你确认时看到的进程记录编号，core 只放弃这份列表和 4.5 那张表的范围都包含的。
   * 记成退出，terminateReason 是 machine_lost。
   */
  cmd("machine.abandon_processes", z.object({ machineId: S, processIds: z.array(S).min(1) })),
  /** 让服务器用自己的 npm 装 Claude Agent SDK（8.2）：网页先提示 Anthropic 的商业条款，你点了才发。 */
  cmd("machine.install_claude_sdk", z.object({ machineId: S })),
  /** 重新探测（2.3 的"重新检测"）。 */
  cmd("machine.refresh", z.object({ machineId: S })),
  /** 在服务器上 clone（第 10 节，D-354）：地址只收 https、ssh、scp 写法（10.2 的校验由 L1 块在 core 里做）。 */
  cmd(
    "project.clone",
    z.object({
      machineId: S,
      url: S.min(1).max(2048),
      targetPath: posixAbsPath(),
      branch: S.min(1).max(255).optional(),
      name: S.min(1).max(200).optional(),
    }),
  ),
  // 平台内部：连接管理报结果（m7-spec 12.2），只由平台提交。
  /** 拿主机指纹的结果（14.2）：成功时 fingerprints 进 pendingHostKeys，等你确认；失败写原因。 */
  cmd(
    "machine.host_key_result",
    z.object({
      machineId: S,
      ok: z.boolean(),
      fingerprints: z.array(HostKeyFingerprint).default([]),
      message: S.nullable().default(null),
    }),
  ),
  /**
   * 连接状态变了（4.6、4.7）。offline 带 lostProcessIds：这台机器上本机库里 running 的进程记录（4.6 第 1 条）。
   * host_key_changed 带看到的新指纹（进 pendingHostKeys）；identity_changed 带握手里报的新身份（进 pendingIdentity）；
   * ready 带握手里报的身份（第一次连上时记成 identity）。
   */
  cmd(
    "machine.link",
    z.object({
      machineId: S,
      state: MachineLinkState,
      reason: S.nullable().default(null),
      lostProcessIds: z.array(S).default([]),
      observedHostKeys: z.array(HostKeyFingerprint).nullable().default(null),
      observedIdentity: MachineIdentity.nullable().default(null),
    }),
  ),
  /** 最近一次探测的事实（3.5，本机已逐项核对过）。 */
  cmd("machine.facts", z.object({ machineId: S, facts: MachineFacts })),
  /**
   * 重连后清理上一次留下的进程的结果（4.4 第 5 条）：gone 之后另对每个提交 process.exited；
   * stuck、unknown、unmentioned（这台机器上 running、助手一个字没提的）记进 Machine.pendingCleanup。
   */
  cmd(
    "machine.cleaned",
    z.object({
      machineId: S,
      gone: z.array(S).default([]),
      stuck: z.array(S).default([]),
      unknown: z.array(S).default([]),
      unmentioned: z.array(S).default([]),
    }),
  ),
  // ---- 设置和密钥 ----
  cmd("settings.update", z.object({ patch: z.record(z.string(), z.unknown()) })),
  cmd("secret.put", z.object({ name: S, ciphertext: S, nonce: S })),
  cmd("secret.delete", z.object({ name: S })),
  cmd("secret.purge_leak", z.object({ values: z.array(S).default([]), secretNames: z.array(S).default([]), report: z.unknown().nullable().default(null) })),
  cmd("codex.windows_sandbox.setup", z.object({})),
  cmd(
    "system.status",
    z.object({
      codex: z.unknown(),
    }),
  ),
]);
export type CommandBody = z.infer<typeof CommandBody>;
/** 提交前的写法（带默认值的字段可以省略）。 */
export type CommandBodyInput = z.input<typeof CommandBody>;
export type CommandType = CommandBody["type"];
export type CommandOf<T extends CommandType> = Extract<CommandBody, { type: T }>;
export type CommandPayload<T extends CommandType> = CommandOf<T>["payload"];

export const Command = z.object({
  commandId: z.string().min(1),
  actor: E.Actor,
  issuedAt: z.string(),
  body: CommandBody,
});
export type Command = z.infer<typeof Command>;

/** 命令的结果：返回给调用方（7.1）。 */
export type CommandOutcome =
  | { status: "accepted"; commandId: string; sequence: number; result: unknown; duplicate: boolean }
  | { status: "rejected"; commandId: string; code: string; message: string; duplicate: boolean };
