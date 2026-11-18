// SPDX-License-Identifier: GPL-3.0-or-later
// 实体快照（m1-spec 2.1、4.3、5.7）。事件里带的就是这些快照，投影按编号覆盖写入。
import { z } from "zod";
import * as E from "./enums.ts";
import { AgentCapabilities, codexCapabilities } from "./capabilities.ts";
import { CODEX_RUNTIME_ID } from "./ids.ts";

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
  /** 这个会话已经提醒过用量（3.8）。里程碑 3 起废弃：不再写，也不再读，旧事件里的值照常读出（m3-spec 1.3）。 */
  usageWarned: z.boolean(),
  createdAt: Iso,
  updatedAt: Iso,
  // ---- 里程碑 2（m2-spec 2.2）。旧事件重放时由 core/src/memory.ts 的 upcast 按这里的默认值补上。 ----
  /** 身份：建好后不能改（m2-spec 2.4）。总 Dot 最多一个。 */
  role: E.DotRole.default("specialist"),
  /** 模型巡检间隔（分钟），不小于 5；null 用 settings.patrol.intervalMin（m2-spec 5.2）。 */
  patrolIntervalMin: z.number().nullable().default(null),
  /** 模型巡检：看门狗命令编号用 seq，lastAt 是上次真正巡检的时间（m2-spec 5.2）。 */
  patrol: z
    .object({ seq: z.number().int().nonnegative(), lastAt: Iso.nullable() })
    .default(() => ({ seq: 0, lastAt: null })),
  // ---- 里程碑 3（m3-spec 2.2）。旧事件重放时由 core/src/memory.ts 的 upcast（M3_FIELDS）补上。 ----
  /**
   * "正在压缩"（m3-spec 7.7、7.14）。写法照 rotating，但运行时和决策函数对它的处理不一样：
   * 不算"挡住"、不拆 Agent、不拒绝 Dot 的工具调用。不加新的 DotStatus（第 13 节第 21 题）。
   */
  compacting: z.boolean().default(false),
});
export type Dot = z.infer<typeof Dot>;

/**
 * 状态板的快照（m2-spec 3.3）：只存比较需要的东西，标题截到 120 字。
 * 总 Dot 的快照里 progress、inputRequired、blockedReason 恒为 null；dots 只有总 Dot 有。
 */
export const BoardSnapshot = z.object({
  at: Iso,
  workOrders: z.record(
    z.string(),
    z.object({
      status: E.WorkOrderStatus,
      title: z.string(),
      progress: z.string().nullable(),
      inputRequired: z.string().nullable(),
      blocked: z.boolean(),
      blockedReason: z.string().nullable(),
      toDotId: z.string().nullable(),
      steps: z.record(z.string(), E.PlanStepStatus),
    }),
  ),
  /** untracked：交接过来、还没挂任务单（m2-spec 2.3）。 */
  agents: z.record(z.string(), z.object({ status: E.AgentStatus, title: z.string(), untracked: z.boolean() })),
  dots: z.record(z.string(), z.object({ health: z.enum(["ok", "paused", "error", "context_full"]) })),
  infoTasks: z.record(z.string(), z.object({ status: E.InfoTaskStatus, mode: E.InfoMode })),
  requests: z.record(z.string(), z.object({ kind: E.RequestKind, title: z.string() })),
});
export type BoardSnapshot = z.infer<typeof BoardSnapshot>;

/**
 * 工具集的当前版本（m2-spec 3.6、m3-spec 5.1、m4-spec 8.1）：M1 的会话是 1，M2 新建的是 2，M3 新建的是 3（加了记忆工具），
 * M4 新建的是 4（agent_spawn 加 agent 参数和"每步审批"）。
 */
export const TOOLSET_VERSION = 4;
/** 认识 agent_spawn 的 agent 参数、能选别的外部智能体和"每步审批"的最低工具集版本（m4-spec 8.1）。更旧的会话一律派 Codex。 */
export const RUNTIME_SELECT_MIN_TOOLSET = 4;
/**
 * 能接总 Dot 的任务单、Dot 之间的消息和交接的最低工具集版本（m3-spec 5.1，第 13 节第 22 题）。
 * "收件方是不是旧会话"一律和它比，不和 TOOLSET_VERSION 比：不然升版本会把所有 M2 的会话都当成旧会话。
 */
export const DOT_WORK_MIN_TOOLSET = 2;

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
  /** 系统提示词里那份完整状态板的快照，只在会话开始时写一次（m2-spec 3.3）。M1 留下的会话为 null。 */
  board: BoardSnapshot.nullable().default(null),
  /** 生成工具集时的版本（m2-spec 3.6）。M1 的会话是 1。 */
  toolsetVersion: z.number().int().positive().default(1),
  // ---- 里程碑 3（m3-spec 2.2） ----
  /** 由哪次压缩产生；你手动新开的、M1/M2 的会话为 null。 */
  compactionId: z.string().nullable().default(null),
  /** 压缩前的那个会话。手动新开会话不填，压缩链在这里断开。 */
  parentSessionId: z.string().nullable().default(null),
  /** 开头有几条平台写入的种子消息，不含复制过来的原文（m3-spec 7.6）。 */
  seedCount: z.number().int().nonnegative().default(0),
  /** lastContextTokens 是平台估的，不是供应商的读数（design 4.6 规则 3）。第一次拿到读数后改回 false。 */
  contextTokensEstimated: z.boolean().default(false),
  /** 这个会话里自动压缩失败了几次（m3-spec 7.8）。 */
  compactFailures: z.number().int().nonnegative().default(0),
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
  /** 这一批消息里带的状态板快照，是之后的基线（m2-spec 3.3）。没带的为 null。 */
  board: BoardSnapshot.nullable().default(null),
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
  // ---- 里程碑 3（m3-spec 2.2、7.11） ----
  /** 这一轮是正常处理投递、压缩前存记忆，还是生成摘要。不是 batch 的轮次不改 Dot 的状态、不发通知（m3-spec 7.14）。 */
  purpose: E.DotTurnPurpose.default("batch"),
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

const RefList = z.array(z.string().max(300)).max(50).default([]);
/** 引用：分支、提交、文件路径、Agent 编号（m2-spec 2.1，D-60 第 1 条）。任务单和 DotMail 共用。 */
export const WorkOrderRefs = z.object({ branches: RefList, commits: RefList, paths: RefList, agentIds: RefList });
export type WorkOrderRefs = z.infer<typeof WorkOrderRefs>;
export function emptyWorkOrderRefs(): WorkOrderRefs {
  return { branches: [], commits: [], paths: [], agentIds: [] };
}

/** 原样转交的 Agent 原始报告（m2-spec 2.1，D-60 第 2 条）。 */
export const ForwardedReportRef = z.object({ agentId: z.string(), turnId: z.string() });
export type ForwardedReportRef = z.infer<typeof ForwardedReportRef>;

/** 停滞检测的计数（m2-spec 5.3）。 */
export const WorkOrderStall = z.object({
  count: z.number().int().nonnegative().default(0),
  level: z.number().int().nonnegative().default(0),
  lastCheckedAt: Iso.nullable().default(null),
  lastErrorSignature: z.string().nullable().default(null),
});
export type WorkOrderStall = z.infer<typeof WorkOrderStall>;

export const WorkOrder = z.object({
  id: z.string(),
  /** 办理它的专业 Dot（m2-spec 2.3）。 */
  dotId: z.string(),
  /** user：你交代、Dot 登记；dot：总 Dot 下发（m2-spec 2.2）。 */
  origin: E.WorkOrderOrigin.default("user"),
  title: z.string(),
  description: z.string(),
  status: E.WorkOrderStatus,
  plan: z.array(PlanStep),
  progress: z.string().nullable(),
  inputRequired: z.string().nullable(),
  result: z.string().nullable(),
  createdAt: Iso,
  updatedAt: Iso,
  // ---- 里程碑 2（m2-spec 2.2）。旧事件重放时由 core/src/memory.ts 的 upcast 按这里的默认值补上。 ----
  /** 下单的总 Dot；origin=user 时为 null。 */
  issuerDotId: z.string().nullable().default(null),
  /** 平台判断这张单是不是由你的消息引起的（m2-spec 3.4）。origin=user 时为 null。 */
  trigger: E.WorkOrderTrigger.nullable().default(null),
  /** 验收标准，总 Dot 下单时必填（D-58）。 */
  acceptanceCriteria: z.string().nullable().default(null),
  /** 待对方拍板的问题（D-58），以最近一次写的为准。 */
  decisionsNeeded: z.array(z.string()).default([]),
  /** 引用（D-60 第 1 条），以最近一次写的为准。 */
  refs: WorkOrderRefs.prefault({}),
  /** 截止时间，UTC 的 toISOString()（m2-spec 2.4）。 */
  deadline: Iso.nullable().default(null),
  deadlineWarned: z.boolean().default(false),
  unacceptedWarned: z.boolean().default(false),
  /** 总 Dot 下单的去重键（D-59 第 5 点）。 */
  dedupeKey: z.string().nullable().default(null),
  /** 返工或改派时引用的原单（D-59 第 3 点）。 */
  basedOnWorkOrderId: z.string().nullable().default(null),
  rejectReason: z.string().nullable().default(null),
  /** "受阻但不需要拍板"的原因，任务单保持 working（D-102）。 */
  blockedReason: z.string().nullable().default(null),
  /** 历次更新附过的原始报告，按先后累计（D-60 第 2 条）。 */
  forwardedReports: z.array(ForwardedReportRef).default([]),
  stall: WorkOrderStall.prefault({}),
  acceptedAt: Iso.nullable().default(null),
  closedAt: Iso.nullable().default(null),
  canceledBy: z.enum(["user", "dot"]).nullable().default(null),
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
  /** 你直接建的 Agent 为 null，直到交给某个 Dot（m2-spec 第 6 节）。为 null 时 workOrderId 也为 null。 */
  dotId: z.string().nullable(),
  workOrderId: z.string().nullable(),
  workspaceId: z.string(),
  accountId: z.string(),
  /** 条目的种类（m4-spec 2.4），派活时由条目定下，方便按种类查询。里程碑 1～3 只有 codex。 */
  driver: E.RuntimeKind.default("codex"),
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
  /**
   * nativeThreadId 指的会话还没真的开起来过（m4-spec 5.4）：Claude 的会话编号进程起来之前就定了、记下了，
   * 开会话成功之前为 true。开会话失败的，下一轮不去恢复它，照"会话恢复不了"开新会话、附接续说明。没有这一项的为 false。
   */
  nativeThreadPending: z.boolean().optional(),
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
  // ---- 里程碑 2（m2-spec 2.2）。旧事件重放时由 core/src/memory.ts 的 upcast 按这里的默认值补上。 ----
  createdBy: z.enum(["dot", "user"]).default("dot"),
  /** 交给 Dot 的时间（m2-spec 6.3）。 */
  takenOverAt: Iso.nullable().default(null),
  /** 从别的状态进入 starting、running、finishing 时记下，在这三个状态之间不变，进入别的状态时清空（setAgent 维护，m2-spec 2.2）。 */
  runningSince: Iso.nullable().default(null),
  /** 上次巡检时这一轮的工具调用数（m2-spec 5.2）。 */
  patrolMark: z.object({ turnId: z.string(), toolCalls: z.number().int().nonnegative() }).nullable().default(null),
  /** 同一错误连续出现的次数（m2-spec 5.4）。 */
  errorStreak: z
    .object({ signature: z.string(), count: z.number().int().nonnegative(), warned: z.boolean() })
    .nullable()
    .default(null),
  /** 连续失败的轮次（m2-spec 5.4）。 */
  failedTurnStreak: z.number().int().nonnegative().default(0),
  // ---- 里程碑 4（m4-spec 2.4、3.4、6.1、13.1）。旧事件重放时由 core/src/memory.ts 的 upcast（M4_FIELDS）补上。 ----
  /** 用的哪个外部智能体条目（m4-spec 2.4）。老事件里没有，补 rt:codex。 */
  runtimeId: z.string().default(CODEX_RUNTIME_ID),
  /** 请求的档位；preset 是降档后实际用的（m4-spec 3.4）。没降过档、老事件都是 null。 */
  levelRequested: E.AgentPreset.nullable().default(null),
  /**
   * 实际能不能联网（m4-spec 3.4，第 15 节第 5 条）：联网开关打开，或者条目在这一档关不住网。代理变量、联网标记、批准卡片、
   * 项目检查的默认值都看它。zod 的默认值只能是常量（false）；老事件由 upcast 按 network 补，不靠这个默认值。
   */
  effectiveNetwork: z.boolean().default(false),
  /** 派活时抄下的条目能力（m4-spec 6.1），决策函数只读这一份。老事件补 Codex 的常量。 */
  capabilities: AgentCapabilities.default(codexCapabilities),
  /** 智能体自己的状态目录（dsh 的 home、Claude 的配置目录，m4-spec 4.2、5.3），派活时定下来。Codex 为 null。 */
  stateDir: z.string().nullable().default(null),
  /** 外部智能体估算的会话累计花费（Claude 的 total_cost_usd，m4-spec 5.8）。别家为 null。 */
  costUsd: z.number().nullable().default(null),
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
  // ---- 里程碑 2（m2-spec 2.2） ----
  /** 这一轮的工具调用次数：command、file_change、tool_call 条目第一次出现时各加一；tool.server 为 opendots 的不算（m2-spec 5.2）。 */
  toolCalls: z.number().int().nonnegative().default(0),
  /** 同一条命令连续跑的次数（m2-spec 5.4）。 */
  repeat: z.object({ hash: z.string(), count: z.number().int().nonnegative(), warned: z.boolean() }).nullable().default(null),
  // ---- 里程碑 4 ----
  /**
   * 推进了外部智能体的队列、还没确认处理的插话（Claude 的 after_tools，m4-spec 5.8）：runner 回 steered 只表示进了队列。
   * 这一轮正常结束就都处理了（被中断停下的 runner 自己说明），结束时清空；轮次没结束进程就没了（平台崩溃、进程退出、停止），
   * 列为没送到。没有这一项的为空。
   */
  queuedSteers: z.array(OutboxMessage).optional(),
});
export type AgentTurn = z.infer<typeof AgentTurn>;

export const FileChange = z.object({
  path: z.string(),
  kind: z.enum(["add", "delete", "update"]),
  added: z.number().int().nullable(),
  removed: z.number().int().nullable(),
});

/** tool_call 条目的工具（m2-spec 2.2）。OpenDots 自己注入的报告服务 server 写 "opendots"。 */
export const ItemTool = z.object({ server: z.string().nullable(), name: z.string() });
export type ItemTool = z.infer<typeof ItemTool>;
/** OpenDots 自己注入的报告服务在 ItemTool.server 里的名字（m2-spec 2.2）。 */
export const OPENDOTS_TOOL_SERVER = "opendots";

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
  /** tool_call 条目的工具（m2-spec 2.2）；别的条目为 null。 */
  tool: ItemTool.nullable().default(null),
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
  /**
   * 里程碑 2：这条通知说的是哪张任务单（`work_order_stalled`、`work_order_overdue`、`work_order_unaccepted`、`work_order_closed`）。
   * 5.3"同一张单的 work_order_stalled 通知只留一条"要按它找；网页按它链到任务单。M1 留下的取 null。
   * `notifications` 表不加列（7.7），按 payload 查。
   */
  workOrderId: z.string().nullable().default(null),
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
  // ---- 里程碑 4（m4-spec 第 10 节）。旧事件重放时由 upcast（M4_FIELDS）补 null。 ----
  /**
   * 合并前的检查因为没有沙箱（本机没装 Codex）跑不了：awaiting_user 是停在 blocked、等你在网页上点"不跑检查直接合并"
   * （命令 branch.merge.skip_checks，只有你能发）；user_approved 是你点了，这次合并不再跑检查。Dot 不能代你点。
   */
  checkSkip: z.enum(["awaiting_user", "user_approved"]).nullable().default(null),
});
export type Merge = z.infer<typeof Merge>;

/** 账号（D-156）。里程碑 4 起一个条目一个账号，编号由 accountIdFor(条目编号) 算（m4-spec 2.2、2.4）。 */
export const Account = z.object({
  id: z.string(),
  driver: E.RuntimeKind.default("codex"),
  label: z.string(),
  limitedUntil: Iso.nullable(),
  /** 最近一次额度快照（D-156）。 */
  lastSnapshot: z
    .object({ usedPercent: z.number().nullable(), resetsAt: Iso.nullable(), at: Iso, raw: Json.nullable() })
    .nullable(),
  updatedAt: Iso,
  // ---- 里程碑 4（m4-spec 2.4）。旧事件重放时由 upcast（M4_FIELDS）补上。 ----
  /** 属于哪个条目。老事件里只有 acc:codex:default，补 rt:codex。 */
  runtimeId: z.string().default(CODEX_RUNTIME_ID),
});
export type Account = z.infer<typeof Account>;

// ---------- 里程碑 4：外部智能体条目（m4-spec 2.2） ----------

/** 按档位填的启动设置（m4-spec 3.7）：模式编号、额外的环境变量和参数。填了的档位才算支持。 */
export const RuntimeLevelLaunch = z.object({
  /** 开会话后用 session/set_mode 切到的模式编号（智能体声明了 modes 的）。 */
  modeId: z.string().nullable().default(null),
  /** 额外的环境变量（不含密钥）。 */
  env: z.record(z.string(), z.string()).default({}),
  args: z.array(z.string()).default([]),
});
export type RuntimeLevelLaunch = z.infer<typeof RuntimeLevelLaunch>;

/** 启动命令（m4-spec 2.2），只有 acp 有。 */
export const RuntimeLaunch = z.object({
  command: z.string(),
  args: z.array(z.string()).default([]),
  /** 不含密钥的环境变量。 */
  env: z.record(z.string(), z.string()).default({}),
  /** 环境变量名 → 密钥库里的密钥名。只在关了代理时用（m4-spec 9.2，第 15 节第 1 条）。 */
  secretEnv: z.record(z.string(), z.string()).default({}),
  /** 注册表来的：注册表里的编号和版本（m4-spec 4.7）。 */
  registryId: z.string().nullable().default(null),
  registryVersion: z.string().nullable().default(null),
  /** 按档位的设置（m4-spec 3.7）。内置 dsh 的由平台按 3.2 节生成。 */
  levels: z.partialRecord(E.AgentPreset, RuntimeLevelLaunch).default({}),
});
export type RuntimeLaunch = z.infer<typeof RuntimeLaunch>;

/** 模型接口（m4-spec 9.2），claude 和 acp 有；订阅登录的 Claude 条目没有。 */
export const RuntimeModelApi = z.object({
  /** 上游模型接口地址。 */
  upstreamUrl: z.string(),
  /** 密钥库里的密钥名。内置的 Claude、dsh 条目建好时还没选（null），启用前要选（m4-spec 2.3）。 */
  secretName: z.string().nullable().default(null),
  /** 经本机代理（默认开，D-269）；关了就是把真密钥放进环境变量。 */
  useProxy: z.boolean().default(true),
  /** 其他 ACP 条目：令牌放进哪个环境变量。 */
  tokenEnv: z.string().optional(),
  /** 其他 ACP 条目：接口地址放进哪个环境变量。 */
  baseUrlEnv: z.string().optional(),
  /** 代理在三条模型接口之外多放行的路径（内置 dsh 的 /v1/files，m4-spec 4.8）。 */
  extraPaths: z.array(z.string()).optional(),
});
export type RuntimeModelApi = z.infer<typeof RuntimeModelApi>;

/** Claude 条目的设置（m4-spec 5.6）。 */
export const RuntimeClaude = z.object({
  /** 认证方式只能在没有未归档的 Agent 用这个条目时改（m4-spec 2.2、5.3）。 */
  auth: E.ClaudeAuth,
  /** 订阅登录时条目自己的配置目录；API 密钥时按 Agent 分开，这里为 null。 */
  configDir: z.string().nullable().default(null),
  /** claude 程序的路径；为空在 PATH 里找。 */
  executable: z.string().nullable().default(null),
});
export type RuntimeClaude = z.infer<typeof RuntimeClaude>;

/** 最近一次检测的结果（m4-spec 2.2、第 7 节）。 */
export const RuntimeStatus = z.object({
  state: E.RuntimeState,
  version: z.string().nullable().default(null),
  /** 只关于版本的那一句提示（低于或高于测试过的版本，m4-spec 7.2）。 */
  versionMessage: z.string().nullable().default(null),
  /** Dot 和网页看到的模型名（ACP 的是显示名，m4-spec 4.3）。 */
  models: z.array(z.string()).default([]),
  /** 可选的思考强度。 */
  efforts: z.array(z.string()).default([]),
  /** 支持的档位（m4-spec 3.4）。 */
  supportedLevels: z.array(E.AgentPreset).default([]),
  /** 能力（m4-spec 6.1）；还没检测出来为 null。 */
  capabilities: AgentCapabilities.nullable().default(null),
  message: z.string().nullable().default(null),
  probedAt: Iso.nullable().default(null),
});
export type RuntimeStatus = z.infer<typeof RuntimeStatus>;

/** 外部智能体条目（m4-spec 2.2）：一家外部智能体加一套认证，也是一个账号。 */
export const AgentRuntime = z.object({
  /** 内置的 rt:codex、rt:claude、rt:acp:deepseek-harness；你加的 rt_<uuidv7>。 */
  id: z.string(),
  kind: E.RuntimeKind,
  /** 显示名，也是 Dot 在 agent_spawn 里填的名字。全局唯一（m4-spec 8.1）。 */
  name: z.string(),
  source: E.RuntimeSource,
  /** 停用只挡新派的 Agent（m4-spec 2.5）。 */
  enabled: z.boolean(),
  /** accountIdFor(id)。 */
  accountId: z.string(),
  /** 为空用这家自己的默认。Codex 的默认模型仍在 settings.codex（m4-spec 2.2）。 */
  defaultModel: z.string().nullable().default(null),
  launch: RuntimeLaunch.nullable().default(null),
  modelApi: RuntimeModelApi.nullable().default(null),
  claude: RuntimeClaude.nullable().default(null),
  status: RuntimeStatus,
  createdAt: Iso,
  updatedAt: Iso,
});
export type AgentRuntime = z.infer<typeof AgentRuntime>;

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

// ---------- 里程碑 2 的新实体（m2-spec 2.1） ----------

/** Dot 之间的一条求助或通知（m2-spec 2.1、3.5）。 */
export const DotMail = z.object({
  id: z.string(),
  fromDotId: z.string(),
  toDotId: z.string(),
  kind: E.DotMailKind,
  workOrderId: z.string().nullable(),
  replyToMailId: z.string().nullable(),
  /** 回复链的层数：不是回复的为 0，回复为被回复那条加一（超过 settings.dots.mailMaxDepth 层拒绝，默认 8）。 */
  depth: z.number().int().nonnegative(),
  title: z.string(),
  body: z.string(),
  decisionsNeeded: z.array(z.string()),
  refs: WorkOrderRefs,
  forwardedReports: z.array(ForwardedReportRef),
  /** 给收件方的那条投递。 */
  deliveryId: z.string(),
  createdAt: Iso,
});
export type DotMail = z.infer<typeof DotMail>;

/** 信息搜集 local 模式能读的范围（m2-spec 2.1、4.3 第 3 条）；web 模式为空。 */
export const InfoScope = z.object({
  /** 登记时算好的绝对路径。 */
  roots: z.array(z.string()),
  /** 对应的工作区（开始时重新核对）。 */
  workspaceIds: z.array(z.string()),
  /** 进一步限定的路径或 glob。 */
  paths: z.array(z.string()),
});
export type InfoScope = z.infer<typeof InfoScope>;

/** 登记时取的上限快照（m2-spec 4.6）。 */
export const InfoLimits = z.object({
  maxModelRequests: z.number().int().positive(),
  maxToolCalls: z.number().int().positive(),
  maxPages: z.number().int().nonnegative(),
  maxCharsRead: z.number().int().positive(),
  maxInputTokens: z.number().int().positive(),
  maxCostUsd: z.number().positive().nullable(),
  timeoutMin: z.number().positive(),
  resultMaxChars: z.number().int().positive(),
  fetchMaxBytes: z.number().int().positive(),
});
export type InfoLimits = z.infer<typeof InfoLimits>;

/** 信息搜集的结果（m2-spec 2.1）。submitted 为 false 表示模型没用 submit_result，取的是最后一条回复。 */
export const InfoResult = z.object({
  summary: z.string(),
  findings: z.array(z.object({ claim: z.string(), sourceRefs: z.array(z.number().int()) })),
  sources: z.array(
    z.object({ n: z.number().int(), kind: z.enum(["url", "file", "mcp"]), ref: z.string(), title: z.string() }),
  ),
  gaps: z.array(z.string()),
  submitted: z.boolean(),
  truncated: z.boolean(),
});
export type InfoResult = z.infer<typeof InfoResult>;

export const InfoFailure = z.object({ kind: E.InfoFailureKind, message: z.string() });
export type InfoFailure = z.infer<typeof InfoFailure>;

/** 信息搜集的累计用量（m2-spec 2.1、4.1）。 */
export const InfoUsage = z.object({
  modelRequests: z.number().int().nonnegative().default(0),
  toolCalls: z.number().int().nonnegative().default(0),
  pagesFetched: z.number().int().nonnegative().default(0),
  charsRead: z.number().int().nonnegative().default(0),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
});
export type InfoUsage = z.infer<typeof InfoUsage>;
export function emptyInfoUsage(): InfoUsage {
  return { modelRequests: 0, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
}

/** 一次信息搜集任务（m2-spec 2.1、第 4 节）。 */
export const InfoTask = z.object({
  id: z.string(),
  dotId: z.string(),
  workOrderId: z.string().nullable(),
  mode: E.InfoMode,
  question: z.string(),
  scope: InfoScope,
  status: E.InfoTaskStatus,
  /** 开了"联网信息搜集要我批准"时的请求（m2-spec 4.2）。 */
  approvalRequestId: z.string().nullable(),
  /** 登记时取 settings.info.model 的快照。 */
  model: ModelRef,
  limits: InfoLimits,
  result: InfoResult.nullable(),
  failure: InfoFailure.nullable(),
  usage: InfoUsage,
  dedupeKey: z.string().nullable(),
  /** 谁要求停下：你在网页上点了停止，或者它挂的任务单结束了（m2-spec 2.4）。 */
  stopRequestedBy: z.enum(["user", "work_order"]).nullable(),
  /** `<数据目录>/info/<id>/log.jsonl`。 */
  logFile: z.string().nullable(),
  createdAt: Iso,
  updatedAt: Iso,
  startedAt: Iso.nullable(),
  completedAt: Iso.nullable(),
});
export type InfoTask = z.infer<typeof InfoTask>;

// ---------- 里程碑 3 的新实体（m3-spec 2.1） ----------

/** 用户档案的单例编号，也是它的记忆仓库（MemoryWrite.scope、MemoryRepo.id）。 */
export const PROFILE_SCOPE = "profile";

/** 一条记忆的内容（MemoryWrite.after 里也是这些，m3-spec 2.1）。 */
export const MemoryContent = z.object({
  type: E.MemoryType,
  /** ≤ 80 字，一行。 */
  title: z.string(),
  /** ≤ 200 字，一行。索引里只放标题和这一句。 */
  description: z.string(),
  /** 正文，Markdown，≤ settings.memory.entryMaxChars。 */
  body: z.string(),
  origin: E.MemoryOrigin,
  /** 来源的编号（ag_、wo_、inf_、dot_、dlv_），只收平台编号格式。 */
  originRef: z.string().nullable(),
});
export type MemoryContent = z.infer<typeof MemoryContent>;

/** 用户档案写入后的内容（MemoryWrite.after，op=profile）。 */
export const ProfileContent = z.object({ body: z.string() });
export type ProfileContent = z.infer<typeof ProfileContent>;

/** 一条私有记忆的当前内容（m3-spec 2.1）。正文就在实体里，读模型能直接给工具和网页用。 */
export const Memory = MemoryContent.extend({
  /** mem_<uuidv7>，平台生成。 */
  id: z.string(),
  dotId: z.string(),
  /** 这条记忆的版本，从 1 起，每次写入加一。 */
  rev: z.number().int().positive(),
  status: E.MemoryStatus,
  createdAt: Iso,
  updatedAt: Iso,
  createdBy: E.MemoryAuthor,
  updatedBy: E.MemoryAuthor,
  /** 最近一次写入（mwr_）。 */
  lastWriteId: z.string(),
});
export type Memory = z.infer<typeof Memory>;

/** 一条记忆的使用次数和最后使用时间（m3-spec 2.1、4.6）。键是记忆编号；第一次被 memory_view 读时才有。 */
export const MemoryUsage = z.object({
  /** 记忆编号。 */
  id: z.string(),
  dotId: z.string(),
  useCount: z.number().int().nonnegative(),
  lastUsedAt: Iso.nullable(),
});
export type MemoryUsage = z.infer<typeof MemoryUsage>;

/**
 * 一次写入的记录（m3-spec 2.1）：谁、什么时候、为什么、写成了什么。只增不改。
 * 它是 D-65 的"活动记录"，也是 git 提交和网页历史、一键撤销的依据。
 */
export const MemoryWrite = z.object({
  /** mwr_<uuidv7>。 */
  id: z.string(),
  /** 仓库：Dot 编号，或者 profile（PROFILE_SCOPE）。 */
  scope: z.string(),
  /** 仓库里的第几次写入，从 1 起连续。git 提交按它排序。 */
  rev: z.number().int().positive(),
  /** 写用户档案时为 null。 */
  memoryId: z.string().nullable(),
  op: E.MemoryWriteOp,
  by: E.MemoryAuthor,
  /** by=dot 时是哪个 Dot。 */
  byDotId: z.string().nullable(),
  /** ≤ 200 字，一行。Dot 写的必填；你在网页上改时可以不填，平台写"用户在网页上修改"。 */
  reason: z.string(),
  /** 一键撤销产生的写入，指向被撤销的那次。 */
  revertOf: z.string().nullable(),
  /** 同一条记忆（或档案）的上一次写入，网页上看差异用。 */
  prevWriteId: z.string().nullable(),
  /** 写完以后的内容：记忆是 MemoryContent，档案只有 { body }；delete 为 null。 */
  after: z.union([MemoryContent, ProfileContent]).nullable(),
  /** 产生它的命令。 */
  commandId: z.string(),
  at: Iso,
});
export type MemoryWrite = z.infer<typeof MemoryWrite>;

/** 一个记忆仓库的版本号（m3-spec 2.1、3.3）。键是 Dot 编号或 profile。 */
export const MemoryRepo = z.object({
  /** Dot 编号，或者 profile。 */
  id: z.string(),
  /** 平台已经记下的最新版本：写入命令里加一。 */
  headRev: z.number().int().nonnegative(),
  /** 已经提交进 git 的版本：由 memory.commit 动作的结果写回。 */
  committedRev: z.number().int().nonnegative(),
  headOid: z.string().nullable(),
  /** 最近一次提交失败的原因，成功后清空。 */
  lastError: z.string().nullable(),
  updatedAt: Iso,
});
export type MemoryRepo = z.infer<typeof MemoryRepo>;

/** 用户档案（m3-spec 2.1、5.3）。单例，键是 profile。还没写过时 rev=0、body=""。 */
export const UserProfile = z.object({
  id: z.literal(PROFILE_SCOPE),
  rev: z.number().int().nonnegative(),
  body: z.string(),
  updatedAt: Iso.nullable(),
  /** 最后保存的人：系统提示词里按它标 source=user 或 source=dot。 */
  updatedBy: E.MemoryAuthor.nullable(),
  updatedByDotId: z.string().nullable(),
  lastWriteId: z.string().nullable(),
});
export type UserProfile = z.infer<typeof UserProfile>;

/** 还没写过的用户档案（读模型里没有这一行时用它）。 */
export function emptyUserProfile(): UserProfile {
  return { id: PROFILE_SCOPE, rev: 0, body: "", updatedAt: null, updatedBy: null, updatedByDotId: null, lastWriteId: null };
}

/** 一次压缩（m3-spec 2.1、第 7 节）：触发原因、走到哪一步、摘要、花费、结果。 */
export const DotCompaction = z.object({
  /** dcp_<uuidv7>。 */
  id: z.string(),
  dotId: z.string(),
  /** 被压缩的会话。 */
  sessionId: z.string(),
  /** 压缩出来的新会话。 */
  newSessionId: z.string().nullable(),
  trigger: E.CompactionTrigger,
  /** 被打断的那一轮要不要在新会话上接着做（m3-spec 7.1、7.9）。 */
  resume: z.boolean(),
  status: E.CompactionStatus,
  memoryFlush: E.MemoryFlushResult,
  /** 存记忆那一轮从旧会话的第几条消息开始，重启时据此判断它做到哪了（m3-spec 7.10）。 */
  flushFromOrdinal: z.number().int().nonnegative().nullable(),
  method: E.CompactionMethod.nullable(),
  /** 压缩前的上下文估算。 */
  tokensBefore: z.number().int().nonnegative(),
  /** 新上下文的估算。 */
  tokensAfter: z.number().int().nonnegative().nullable(),
  /** 旧会话里保留原文从第几条开始；全部换成摘要时为 null。 */
  cutOrdinal: z.number().int().nonnegative().nullable(),
  /** 摘要原文（已脱敏），swapping 时写入，重启后不用重新生成。 */
  summary: z.string().nullable(),
  /**
   * 序列化的摘要实际覆盖的最早一条消息的时间（localTimeWithOffset），swapping 时和摘要一起写入：紧急压缩的种子里要写
   * "摘要只覆盖了从……起的内容"（m3-spec 7.6），换会话那一步重启后也照这个写。沿用前缀的摘要、一条原文都没取到的为 null。
   * 后加的字段（整体审查 restart-emergency-coveredfrom-lost）：旧事件重放时由 core/src/memory.ts 的 M3_FIELDS 补 null。
   */
  coveredFrom: z.string().nullable().default(null),
  /** 存记忆那一轮和摘要请求的花费之和（m3-spec 7.11）。 */
  costUsd: z.number().nonnegative(),
  /** 这次压缩产生的 Dot 轮次。 */
  turnIds: z.array(z.string()),
  error: z.string().nullable(),
  startedAt: Iso,
  endedAt: Iso.nullable(),
});
export type DotCompaction = z.infer<typeof DotCompaction>;
