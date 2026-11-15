// SPDX-License-Identifier: GPL-3.0-or-later
// 实体快照（m1-spec 2.1、4.3、5.7）。事件里带的就是这些快照，投影按编号覆盖写入。
import { z } from "zod";
import * as E from "./enums.ts";

const Iso = z.string(); // ISO 8601 时间
const Json = z.unknown();

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  rootPath: z.string(),
  defaultBranch: z.string(),
  description: z.string().default(""),
  /** "什么算文档"的规则（6.5），glob。 */
  docRules: z.array(z.string()),
  /** 新建工作区时要复制的、被 git 忽略的文件（6.1），相对项目根目录。 */
  copyIgnoredFiles: z.array(z.string()),
  isGitRepo: z.boolean(),
  createdAt: Iso,
  updatedAt: Iso,
});
export type Project = z.infer<typeof Project>;

export const DEFAULT_DOC_RULES = ["*.md", "*.txt", "docs/**", "README*", "AGENTS.md", "CLAUDE.md"];

/**
 * 检查命令在哪些情况下跑（6.4）。只对检查命令有意义，初始化命令没有。
 * readOnlyAgents 只在 afterReport 打开时起作用：只读预设的 Agent 交回汇报后也跑（在只读沙箱里）。
 */
export const CheckRunOn = z.object({
  /** 每次交回汇报后跑。 */
  afterReport: z.boolean().default(true),
  /** 只读预设的 Agent 交回汇报后也跑（默认不跑，D-158）。 */
  readOnlyAgents: z.boolean().default(false),
  /** 合并前的合并检查里跑（6.6 第 2 步）。 */
  beforeMerge: z.boolean().default(true),
});
export type CheckRunOn = z.infer<typeof CheckRunOn>;

export const DEFAULT_CHECK_RUN_ON: Readonly<CheckRunOn> = Object.freeze({ afterReport: true, readOnlyAgents: false, beforeMerge: true });

export const CommandConfig = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: E.CommandConfigKind,
  name: z.string(),
  /** 一行命令，由平台的 shell 执行（Linux/macOS: sh -c；Windows: powershell -Command）。 */
  commandLine: z.string(),
  timeoutSec: z.number().int().positive(),
  /** 检查命令在哪些情况下跑；初始化命令为 null。早期的检查命令没有这一项，按默认值算（见 checkRunOn）。 */
  runOn: CheckRunOn.nullable().default(null),
  status: E.CommandConfigStatus,
  requestId: z.string().nullable(),
  /** 被哪一条新的取代。 */
  supersededBy: z.string().nullable().default(null),
  createdAt: Iso,
  updatedAt: Iso,
});
export type CommandConfig = z.infer<typeof CommandConfig>;

/** 检查命令实际生效的运行时机：没有记录（早期数据）的按默认值；初始化命令返回 null。 */
export function checkRunOn(cfg: Pick<CommandConfig, "kind"> & { runOn?: CheckRunOn | null | undefined }): CheckRunOn | null {
  if (cfg.kind !== "check") return null;
  return { ...DEFAULT_CHECK_RUN_ON, ...cfg.runOn };
}

/** 什么时候挑检查命令：交回汇报后（看交回汇报的 Agent 的预设），或者合并前。 */
export type CheckOccasion = { when: "after_report"; preset: E.AgentPreset } | { when: "before_merge" };

/** 从已批准的检查命令里挑出这个时机要跑的，保持原来的顺序（6.4）。决策函数和执行器用同一个规则。 */
export function selectChecks<T extends Pick<CommandConfig, "kind"> & { runOn?: CheckRunOn | null | undefined }>(configs: readonly T[], occasion: CheckOccasion): T[] {
  return configs.filter((c) => {
    const r = checkRunOn(c);
    if (!r) return false;
    if (occasion.when === "before_merge") return r.beforeMerge;
    return r.afterReport && (occasion.preset !== "read_only" || r.readOnlyAgents);
  });
}

export const Workspace = z.object({
  id: z.string(),
  projectId: z.string(),
  path: z.string(),
  kind: E.WorkspaceKind,
  status: E.WorkspaceStatus,
  branch: z.string().nullable(),
  /** 新建 worktree 时的起点（分支或提交）。 */
  baseRef: z.string().nullable(),
  shortName: z.string().nullable(),
  workOrderId: z.string().nullable(),
  mergeId: z.string().nullable(),
  initFailReason: z.string().nullable(),
  /** 最近一次初始化的检查运行。 */
  initCheckRunId: z.string().nullable(),
  /** 检查产物清单（6.4，D-158），相对路径，跨轮次保留。 */
  artifacts: z.array(z.string()),
  createdAt: Iso,
  updatedAt: Iso,
});
export type Workspace = z.infer<typeof Workspace>;

export const ModelRef = z.object({
  /** pi-ai 的供应商名，比如 anthropic、openai、deepseek、ollama；测试里用 faux。 */
  provider: z.string(),
  modelId: z.string(),
  reasoning: z.string().nullable().default(null),
  /** 自定义 OpenAI 兼容接口的地址；为空用供应商默认值。 */
  baseUrl: z.string().nullable().default(null),
  /** 密钥名（secrets 表），为空用供应商默认的环境变量。 */
  apiKeySecret: z.string().nullable().default(null),
  contextWindow: z.number().int().positive().nullable().default(null),
});
export type ModelRef = z.infer<typeof ModelRef>;

export const Dot = z.object({
  id: z.string(),
  name: z.string(),
  /** 职责说明（3.9）。 */
  charter: z.string(),
  model: ModelRef,
  projectIds: z.array(z.string()),
  permissionCeiling: E.AgentPreset,
  /** 默认编排指引（design.md 6.7），为空用平台默认的。 */
  orchestrationGuide: z.string().nullable(),
  status: E.DotStatus,
  pauseReason: E.DotPauseReason.nullable(),
  errorMessage: z.string().nullable(),
  currentSessionId: z.string().nullable(),
  /** "正在换会话"（3.8）。 */
  rotating: z.boolean(),
  /** 这个会话已经提醒过用量（3.8）。 */
  usageWarned: z.boolean(),
  createdAt: Iso,
  updatedAt: Iso,
});
export type Dot = z.infer<typeof Dot>;

export const DotSession = z.object({
  id: z.string(),
  dotId: z.string(),
  status: E.DotSessionStatus,
  nonce: z.string(),
  systemPrompt: z.string(),
  /** 工具集（名字、说明、参数的 JSON Schema），会话开始时原样存下。 */
  tools: z.array(z.object({ name: z.string(), description: z.string(), parameters: Json })),
  startedAt: Iso,
  endedAt: Iso.nullable(),
  /** 最近一次读到的上下文 token 数（3.8）。 */
  lastContextTokens: z.number().int().nullable(),
});
export type DotSession = z.infer<typeof DotSession>;

export const DotMessage = z.object({
  dotId: z.string(),
  sessionId: z.string(),
  ordinal: z.number().int().nonnegative(),
  messageId: z.string(),
  role: z.string(),
  excluded: z.boolean(),
  createdAt: Iso,
  /** pi 的消息原样存下（AgentMessage）。 */
  message: Json,
});
export type DotMessage = z.infer<typeof DotMessage>;

export const DotTurn = z.object({
  id: z.string(),
  sessionId: z.string(),
  dotId: z.string(),
  startedAt: Iso,
  endedAt: Iso.nullable(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  cacheReadTokens: z.number().int().nullable(),
  cacheWriteTokens: z.number().int().nullable(),
  costUsd: z.number().nullable(),
  toolCalls: z.number().int(),
  modelRequests: z.number().int(),
  errorKind: z.string().nullable(),
  errorMessage: z.string().nullable(),
});
export type DotTurn = z.infer<typeof DotTurn>;

export const Delivery = z.object({
  id: z.string(),
  dotId: z.string(),
  sessionId: z.string().nullable(),
  status: E.DeliveryStatus,
  kind: E.DeliveryKind,
  source: E.DeliverySource,
  /** 信封条目上的属性，比如 agent、work_order、check（3.3）。值都是平台给的编号或短词。 */
  attrs: z.record(z.string(), z.string()),
  /** 正文。来源不是 user 的，拼信封时再转义（3.3）。 */
  text: z.string(),
  agentId: z.string().nullable(),
  droppedReason: z.string().nullable(),
  createdAt: Iso,
  deliveredAt: Iso.nullable(),
});
export type Delivery = z.infer<typeof Delivery>;

export const PlanStep = z.object({
  id: z.string(),
  title: z.string(),
  status: E.PlanStepStatus,
  dependsOn: z.array(z.string()),
  agentIds: z.array(z.string()),
  notes: z.string().nullable(),
});
export type PlanStep = z.infer<typeof PlanStep>;

export const WorkOrder = z.object({
  id: z.string(),
  dotId: z.string(),
  origin: z.literal("user"),
  title: z.string(),
  description: z.string(),
  status: E.WorkOrderStatus,
  plan: z.array(PlanStep),
  progress: z.string().nullable(),
  inputRequired: z.string().nullable(),
  result: z.string().nullable(),
  createdAt: Iso,
  updatedAt: Iso,
});
export type WorkOrder = z.infer<typeof WorkOrder>;

export const OutboxMessage = z.object({
  id: z.string(),
  text: z.string(),
  mode: E.SendMode,
  from: z.enum(["dot", "user", "platform"]),
  createdAt: Iso,
});
export type OutboxMessage = z.infer<typeof OutboxMessage>;

export const AgentFinishing = z.object({
  turnId: z.string(),
  endKind: E.TurnEndKind,
  /** 收尾流程走到第几步（4.8）：1 等命令结束、2 检查点、3 看汇报、4 检查、5 投递、6 发存着的消息。 */
  step: z.number().int().min(1).max(6),
  followupAsked: z.boolean(),
  /** 进程退出或平台重启，追问跳过（4.8、5.8）。 */
  followupSkippedReason: z.string().nullable(),
  failureMessage: z.string().nullable(),
  checkpointEffectId: z.string().nullable(),
  checkRunId: z.string().nullable(),
  scopeEffectId: z.string().nullable(),
  /** 第 1 步等命令结束超时，已经结束进程树（5.6），不再等。 */
  drainForced: z.boolean().default(false),
  startedAt: Iso,
});
export type AgentFinishing = z.infer<typeof AgentFinishing>;

export const Agent = z.object({
  id: z.string(),
  dotId: z.string(),
  workOrderId: z.string().nullable(),
  workspaceId: z.string(),
  accountId: z.string(),
  driver: z.literal("codex"),
  status: E.AgentStatus,
  title: z.string(),
  /** 任务简报（第一轮的消息）。 */
  brief: z.string(),
  model: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  preset: E.AgentPreset,
  network: z.boolean(),
  /** 改动范围（6.3），glob；为空表示没声明。 */
  changeScope: z.array(z.string()).nullable(),
  allowSharedWrite: z.boolean(),
  dedupeKey: z.string().nullable(),
  nativeThreadId: z.string().nullable(),
  /** 第几代进程（5.2）。 */
  generation: z.number().int().nonnegative(),
  sessionLoaded: z.boolean(),
  /** 起点提交（6.2、6.3）。 */
  startCommit: z.string().nullable(),
  currentTurnId: z.string().nullable(),
  turnCount: z.number().int().nonnegative(),
  briefSent: z.boolean(),
  outbox: z.array(OutboxMessage),
  /** 待送答案：responseCapability 为 message、已回答但要排队的提问（4.9）。 */
  pendingAnswerRequestIds: z.array(z.string()),
  /** 为什么在排队（2.3）。 */
  queuedReason: z.enum(["concurrency", "account_limited", "workspace_not_ready", "write_lock", "spawn_approval"]).nullable(),
  spawnApprovalRequestId: z.string().nullable(),
  /** 开始排队的时间，排队的 Agent 按它先来先到（5.1）。 */
  queuedAt: Iso.nullable(),
  /** queued 之后要做什么（D-146、D-156）。 */
  pendingIntent: z.enum(["start", "send", "limit_resume"]).nullable(),
  /** 因为存着消息而排队之前的状态：要发的东西没了（比如重启清空了待发列表）时退回这个状态（m1-impl-notes）。 */
  queuedFrom: E.AgentStatus.nullable().default(null),
  finishing: AgentFinishing.nullable(),
  /** "应要求中断"：interrupt_then_send 或你点的中断（4.8、4.9）。 */
  interruptRequested: z.boolean(),
  limited: z
    .object({
      /** 受限开始的事件序号，用于定时器编号（5.2）。 */
      sinceSequence: z.number().int(),
      resumeAt: Iso.nullable(),
    })
    .nullable(),
  stopping: z
    .object({
      requestedAt: Iso,
      by: z.enum(["user", "dot", "work_order", "platform"]),
      /** 结束进程那一步的时间，停止超时从这里算（4.5）。 */
      terminateIssuedAt: Iso.nullable(),
      timedOut: z.boolean(),
      droppedMessages: z.array(OutboxMessage),
      checkpointEffectId: z.string().nullable(),
      turnIdAtStop: z.string().nullable(),
    })
    .nullable(),
  stopReason: z.string().nullable(),
  failReason: z.string().nullable(),
  archivePending: z.boolean(),
  /** 最近一次上下文用量（4.3 usage.updated）。 */
  usage: z
    .object({
      contextTokens: z.number().int().nullable(),
      totalTokens: z.number().int().nullable(),
      window: z.number().int().nullable(),
      isEstimate: z.boolean(),
    })
    .nullable()
    .default(null),
  /** 最近一次有动静的时间（看门狗用，5.6）。 */
  lastActivityAt: Iso.nullable(),
  /** 进程空闲开始的时间（5.6）。 */
  idleSince: Iso.nullable(),
  /** 每次状态变化加一，看门狗命令编号用（5.2）。 */
  version: z.number().int().nonnegative(),
  createdAt: Iso,
  updatedAt: Iso,
});
export type Agent = z.infer<typeof Agent>;

export const Report = z.object({
  status: z.enum(["done", "partial", "blocked", "failed"]),
  summary: z.string(),
  changes: z.string().default(""),
  openIssues: z.string().default(""),
  decisionsNeeded: z.string().default(""),
});
export type Report = z.infer<typeof Report>;

export const AgentTurn = z.object({
  id: z.string(),
  agentId: z.string(),
  ordinal: z.number().int().nonnegative(),
  kind: z.enum(["brief", "message", "followup", "limit_resume", "answer"]),
  status: E.AgentTurnStatus,
  nativeTurnId: z.string().nullable(),
  /** 这一轮发给 Agent 的消息。 */
  input: z.string(),
  /** 附在这一轮前面的、用新消息回答的提问（D-155），这一轮开始后转为 resolved。 */
  answerRequestIds: z.array(z.string()).default([]),
  checkpointCommit: z.string().nullable(),
  checkpointError: z.string().nullable(),
  report: Report.nullable(),
  /** 汇报全文超过约 8000 字时存成的文件（4.7）。 */
  reportFile: z.string().nullable(),
  scope: z
    .object({ declared: z.boolean(), outOfScope: z.array(z.string()), changed: z.array(z.string()) })
    .nullable(),
  checkRunId: z.string().nullable(),
  endKind: E.TurnEndKind.nullable(),
  failure: z.object({ kind: E.TurnFailureKind, message: z.string() }).nullable(),
  lastAgentMessage: z.string().nullable(),
  startedAt: Iso,
  completedAt: Iso.nullable(),
});
export type AgentTurn = z.infer<typeof AgentTurn>;

export const FileChange = z.object({
  path: z.string(),
  kind: z.enum(["add", "delete", "update"]),
  added: z.number().int().nullable(),
  removed: z.number().int().nullable(),
});

export const Item = z.object({
  id: z.string(),
  agentId: z.string(),
  turnId: z.string().nullable(),
  ordinal: z.number().int().nonnegative(),
  type: E.ItemType,
  status: E.ItemStatus,
  nativeId: z.string().nullable(),
  text: z.string().nullable(),
  command: z.string().nullable(),
  cwd: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  /** 输出的最后约 50 行（D-145）。 */
  outputTail: z.string().nullable(),
  outputFile: z.string().nullable(),
  files: z.array(FileChange).nullable(),
  requestId: z.string().nullable(),
  createdAt: Iso,
  updatedAt: Iso,
});
export type Item = z.infer<typeof Item>;

export const Request = z.object({
  id: z.string(),
  kind: E.RequestKind,
  status: E.RequestStatus,
  responseCapability: E.ResponseCapability,
  agentId: z.string().nullable(),
  dotId: z.string().nullable(),
  turnId: z.string().nullable(),
  generation: z.number().int().nullable(),
  /** 原生请求的方法和参数（审批、提问），回复时按它的格式。 */
  nativeMethod: z.string().nullable(),
  nativeParams: Json.nullable(),
  title: z.string(),
  /** 提问或审批的正文。提问有完整问题文本时，这里就是全文（D-155）。 */
  body: z.string(),
  hasFullText: z.boolean(),
  isBlocking: z.boolean(),
  /** 可选的回复（审批的几种决定，提问的选项）。 */
  options: z.array(z.object({ id: z.string(), label: z.string() })),
  /** 这条请求附带的数据：工作区申请、派活批准、命令批准的参数。 */
  data: Json.nullable(),
  response: Json.nullable(),
  answeredBy: z.enum(["user", "dot", "platform"]).nullable(),
  notResumableReason: z.string().nullable(),
  /** 看门狗已经提醒过几次（5.6）。 */
  reminders: z.number().int().nonnegative(),
  createdAt: Iso,
  answeredAt: Iso.nullable(),
  resolvedAt: Iso.nullable(),
});
export type Request = z.infer<typeof Request>;

export const Notification = z.object({
  id: z.string(),
  kind: E.NotificationKind,
  status: E.NotificationStatus,
  dotId: z.string().nullable(),
  agentId: z.string().nullable(),
  title: z.string(),
  body: z.string(),
  createdAt: Iso,
  readAt: Iso.nullable(),
});
export type Notification = z.infer<typeof Notification>;

export const CheckResult = z.object({
  commandConfigId: z.string().nullable(),
  name: z.string(),
  commandLine: z.string(),
  status: z.enum(["passed", "failed", "timed_out", "cancelled", "skipped"]),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int(),
  outputTail: z.string(),
  outputFile: z.string().nullable(),
});
export type CheckResult = z.infer<typeof CheckResult>;

export const CheckRun = z.object({
  id: z.string(),
  kind: E.CheckRunKind,
  agentId: z.string().nullable(),
  turnId: z.string().nullable(),
  mergeId: z.string().nullable(),
  workspaceId: z.string(),
  status: E.CheckRunStatus,
  results: z.array(CheckResult),
  /** 这次检查新出现的产物（6.4）。 */
  artifacts: z.array(z.string()),
  /** 检查时工作区的文件树（工作区干净时），合并时用来判断能不能跳过检查（6.6）。 */
  tree: z.string().nullable().default(null),
  startedAt: Iso.nullable(),
  completedAt: Iso.nullable(),
});
export type CheckRun = z.infer<typeof CheckRun>;

export const Merge = z.object({
  id: z.string(),
  projectId: z.string(),
  dotId: z.string(),
  workOrderId: z.string().nullable(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  status: E.MergeStatus,
  /** 生成合并提交时目标分支指向的提交（6.6）。 */
  oldTarget: z.string().nullable(),
  mergeCommit: z.string().nullable(),
  tree: z.string().nullable(),
  conflictFiles: z.array(z.string()),
  checkRunId: z.string().nullable(),
  tempWorkspaceId: z.string().nullable(),
  /** 目标分支签出在哪个目录里（merge.prepare 的结果，应用前核对那个工作区的写锁，6.6）。 */
  checkedOutAt: z.string().nullable().default(null),
  /** 第几次尝试（旧值对不上会回到第 1 步）。 */
  attempt: z.number().int().nonnegative(),
  message: z.string().nullable(),
  createdAt: Iso,
  updatedAt: Iso,
});
export type Merge = z.infer<typeof Merge>;

export const Account = z.object({
  id: z.string(),
  driver: z.literal("codex"),
  label: z.string(),
  limitedUntil: Iso.nullable(),
  /** 最近一次额度快照（D-156）。 */
  lastSnapshot: z
    .object({ usedPercent: z.number().nullable(), resetsAt: Iso.nullable(), at: Iso, raw: Json.nullable() })
    .nullable(),
  updatedAt: Iso,
});
export type Account = z.infer<typeof Account>;

export const ManagedProcess = z.object({
  id: z.string(),
  ownerKind: E.ProcessOwnerKind,
  ownerId: z.string(),
  agentId: z.string().nullable(),
  generation: z.number().int().nonnegative(),
  pid: z.number().int(),
  startedAtOs: z.string(),
  commandLine: z.string(),
  /** cgroup 路径、Job 对象名或进程组号（D-138）。 */
  container: z.string(),
  status: E.ProcessStatus,
  terminateReason: E.TerminateReason.nullable(),
  exitCode: z.number().int().nullable(),
  updatedAt: Iso,
});
export type ManagedProcess = z.infer<typeof ManagedProcess>;

export const SystemStatus = z.object({
  codex: z.object({
    version: z.string().nullable(),
    loggedIn: z.boolean().nullable(),
    /** model/list 读到的可选模型（隐藏的不算）。 */
    models: z.array(z.string()).default([]),
    windowsSandbox: z
      .object({
        mode: E.WindowsSandboxMode,
        effective: z.enum(["mxc", "elevated"]).nullable(),
        readiness: z.string().nullable(),
        probeOk: z.boolean().nullable(),
        probeMessage: z.string().nullable(),
        setupInProgress: z.boolean(),
      })
      .nullable(),
    message: z.string().nullable(),
  }),
  updatedAt: Iso,
});
export type SystemStatus = z.infer<typeof SystemStatus>;
