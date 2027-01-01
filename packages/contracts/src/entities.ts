// SPDX-License-Identifier: GPL-3.0-or-later
import { RuntimeDiagnostic } from "./runtime-diagnostics.ts";
import { ManagedBinding } from "./managed-context.ts";
import { SkillPackage, WorkflowPolicy, DEFAULT_SKILL_IDS } from "./skills.ts";
import { WorkOrderExecutionPolicy } from "./workflow.ts";
import { ManagedOrder, MergeCheckpoint, StepRecord } from "./goals.ts";
// 实体快照（m1-spec 2.1、4.3、5.7）。事件里带的就是这些快照，投影按编号覆盖写入。
import { z } from "zod";
import * as E from "./enums.ts";
import { AgentCapabilities, codexCapabilities } from "./capabilities.ts";
import { CODEX_RUNTIME_ID } from "./ids.ts";
import { absPath, posixAbsPath } from "./abs-path.ts";
import { Responsibility } from "./responsibility.ts";
import { HostEnvironment } from "./agent-target.ts";

const Iso = z.string(); // ISO 8601 时间
const Json = z.unknown();

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  rootPath: absPath(),
  defaultBranch: z.string(),
  description: z.string().default(""),
  /** "什么算文档"的规则（6.5），glob。 */
  docRules: z.array(z.string()),
  /** 新建工作区时要复制的、被 git 忽略的文件（6.1），相对项目根目录。 */
  copyIgnoredFiles: z.array(z.string()),
  isGitRepo: z.boolean(),
  createdAt: Iso,
  updatedAt: Iso,
  // ---- 里程碑 7（m7-spec 12.3）。旧事件重放时由 core/src/memory.ts 的 upcast 按这里的默认值补上（K2 块）。 ----
  /** 项目在哪台服务器上（Machine.id）；null 是本机。登记后不能改。远端项目的 rootPath 是服务器上的 posix 路径。 */
  machineId: z.string().nullable().default(null),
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
  /**
   * 一行命令，由平台的 shell 执行（server 的 workspace/sandbox.ts 的 shellFor）。
   * - Linux、macOS：`sh -c <命令>`。
   * - Windows：`powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <前缀><命令>`（Windows PowerShell 5.1）。
   *   前缀是 WINDOWS_PS_UTF8_PREFIX，把 PowerShell 的输出编码改成不带 BOM 的 UTF-8，中文的报错不再乱码。
   *   副作用：只按 OEM 代码页（简体中文系统是 936）输出的老工具（cmd 的内置命令之类），输出反而成了乱码。
   */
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
  path: absPath(),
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
  // ---- 里程碑 7（m7-spec 12.3） ----
  /** 冗余，从项目来（machineOf(ws) 仍按项目推，找不到就抛错，不回落本机）。null 是本机。 */
  machineId: z.string().nullable().default(null),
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

// ---------- 里程碑 5：Dot 的大脑和花费上限（m5-spec 2.1、6.4） ----------

/** 外部大脑的种类：Codex、Claude。ACP 条目不能当大脑（m5-spec 2.1）。 */
export const ExternalBrainKind = z.enum(["codex", "claude"]);
export type ExternalBrainKind = z.infer<typeof ExternalBrainKind>;

export const ApiBrain = z.object({ kind: z.literal("api") });
export const ExternalBrain = z.object({
  kind: ExternalBrainKind,
  /** 已启用的条目，种类和 kind 一致。 */
  runtimeId: z.string(),
  /** null 用条目的默认模型。 */
  model: z.string().nullable().default(null),
  /** null 用对方的默认值。 */
  effort: z.string().nullable().default(null),
  /** 你手动覆盖的窗口；null 用对方上报的（m5-spec 2.11）。 */
  contextWindow: z.number().int().positive().nullable().default(null),
  /**
   * D-308 的退路（第 16 节第 23 题，D-310、D-311 修订）：Codex 的自带工具关不干净（dotToolCheck 核对过、没通过）时，你在网页上
   * 勾了"我知道它可能执行只读命令"才能选 Codex，这个 Dot 跑在退路模式上（自带工具只记录、不暂停，网页标"不执行命令只靠提示词"）。
   * 核对通过时不看它。只能你在网页上勾（D 块的入口核对）；收回总是可以的。Claude 不看它。
   */
  readOnlyCommandsAck: z.boolean().default(false),
});
export type ExternalBrain = z.infer<typeof ExternalBrain>;
/** Dot 的大脑（m5-spec 2.1）。api 时模型在 Dot.model；外部大脑时 Dot.model 为 null，模型在 brain.model。 */
export const DotBrain = z.discriminatedUnion("kind", [ApiBrain, ExternalBrain]);
export type DotBrain = z.infer<typeof DotBrain>;

/** 一种花费上限（m5-spec 6.4）：inherit 用全局默认，none 不设，usd 是这个 Dot 自己的。 */
export const BudgetCap = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("inherit") }),
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("usd"), usd: z.number().min(0.01) }),
]);
export type BudgetCap = z.infer<typeof BudgetCap>;
export const DotBudget = z.object({
  daily: BudgetCap.default({ kind: "inherit" }),
  monthly: BudgetCap.default({ kind: "inherit" }),
});
export type DotBudget = z.infer<typeof DotBudget>;

export const Dot = z.object({
  contextGeneration: z.number().int().positive().optional(),
  skillIds: z.array(z.string()).default(DEFAULT_SKILL_IDS),
  workflowPolicy: WorkflowPolicy.default("off"),
  id: z.string(),
  name: z.string(),
  /** 职责说明（3.9）。 */
  charter: z.string(),
  responsibility: Responsibility.optional(),
  /** API 大脑的模型。外部大脑时为 null（m5-spec 2.1），用 apiModelOf 取。 */
  model: ModelRef.nullable(),
  projectIds: z.array(z.string()),
  permissionCeiling: E.AgentPreset,
  /** 只能由用户开启；总 Dot 仍不能派外部 Agent。 */
  allowHostAgents: z.boolean().default(false),
  /** 里程碑 7（m7-spec 11.1，D-353）：这个 Dot 能在哪几台服务器上派电脑任务（Machine.id），默认空。只能你在网页上改。 */
  hostMachineIds: z.array(z.string()).default([]),
  /** 默认编排指引（design.md 6.7），为空用平台默认的。 */
  orchestrationGuide: z.string().nullable(),
  /** 归档后保留会话和费用历史，停止接收工作。旧快照没有此字段。 */
  archivedAt: Iso.optional(),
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
  // ---- 里程碑 5（m5-spec 2.1、6.4～6.6）。旧事件重放时由 core/src/memory.ts 的 upcast（M5_FIELDS）补上。 ----
  /** 大脑。老数据是 API 大脑。 */
  brain: DotBrain.default({ kind: "api" }),
  /** 日、月花费上限，默认都按全局。只有你能改。 */
  budget: DotBudget.prefault({}),
  /** 因花费上限暂停时的周期："2026-11-19"（日）或 "2026-11"（月）。别的暂停为 null。 */
  pausedPeriod: z.string().nullable().default(null),
  /** 因额度用完暂停（account_limit）时，到点自动恢复的时间（m5-spec 2.14）。别的暂停为 null。 */
  pausedUntil: Iso.nullable().default(null),
  /** 放行（m5-spec 6.6）：这个日期、月份里不再按这种上限挡。过期的由 budget_period 清掉。 */
  capOverride: z.object({ daily: z.string().optional(), monthly: z.string().optional() }).default({}),
  // ---- 里程碑 6（m6-spec 4.7） ----
  /**
   * 全局暂停期间本该自动恢复、被改成因 platform 暂停的 Dot（额度到点、花费周期翻过、压缩或换会话做完）：原来的暂停原因，
   * 或者原来的状态（error、context_full）。总 Dot 之前收到过它"异常"的说明，platform.resume 恢复它时补一条"恢复正常了"；
   * 只因全局暂停而暂停的 Dot 没有这一项（总 Dot 没收到过"暂停了"，也就不发"恢复了"）。原因不再是 platform 时清掉。
   */
  platformHeldFrom: z.union([E.DotPauseReason, z.enum(["error", "context_full"])]).nullable().optional(),
});
export type Dot = z.infer<typeof Dot>;

/** API 大脑的 Dot 的模型。外部大脑（或者模型意外为空）时抛错：pi 的 DotRuntime 只给 API 大脑建（m5-spec 2.1）。 */
export function apiModelOf(dot: Pick<Dot, "id" | "model">): ModelRef {
  if (!dot.model) throw new Error(`Dot ${dot.id} 不是 API 大脑，没有 model`);
  return dot.model;
}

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
 * M4 新建的是 4（agent_spawn 加 agent 参数和"每步审批"），M5 新建的是 5（schedule_request，任务单加 budgetUsd，m5-spec 13.3）。
 * 6 是显式的电脑任务，7 是平台 Skill 和工作流，8 是 agent_spawn 的 host 目标可以带 machineId（m7-spec 11.1，D-353）。
 */
export const TOOLSET_VERSION = 8;
/** 认识 agent_spawn 的 agent 参数、能选别的外部智能体和"每步审批"的最低工具集版本（m4-spec 8.1）。更旧的会话一律派 Codex。 */
export const RUNTIME_SELECT_MIN_TOOLSET = 4;
/**
 * 能接总 Dot 的任务单、Dot 之间的消息和交接的最低工具集版本（m3-spec 5.1，第 13 节第 22 题）。
 * "收件方是不是旧会话"一律和它比，不和 TOOLSET_VERSION 比：不然升版本会把所有 M2 的会话都当成旧会话。
 */
export const DOT_WORK_MIN_TOOLSET = 2;

export const DotSession = z.object({
  skillSnapshot: z.array(SkillPackage).default([]),
  replyStyleVersion: z.number().int().nonnegative().default(0),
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
  // ---- 里程碑 5（m5-spec 2.2）：只在 payload 里，dot_sessions 表不加列。旧事件由 upcast（M5_FIELDS）补默认值。 ----
  /** 会话开始时大脑的快照，会话内不变；大脑改了就接替。老会话是 API 大脑。 */
  brain: DotBrain.default({ kind: "api" }),
  /** Codex 的线程编号，或 Claude 的会话编号。 */
  nativeThreadId: z.string().nullable().default(null),
  /** 已经发出开线程的请求、还没确认（m5-spec 2.2）。 */
  nativeThreadPending: z.boolean().default(false),
  /** 对方最近上报的窗口。 */
  contextWindow: z.number().int().positive().nullable().default(null),
  /** 对方自动压缩的阈值。 */
  autoCompactLimit: z.number().int().positive().nullable().default(null),
  /** 对方内置提示词和工具定义的固定开销，估算用（m5-spec 2.11）。 */
  baseOverheadTokens: z.number().int().nonnegative().nullable().default(null),
  /** 最近的上下文占用。 */
  usage: z
    .object({ tokens: z.number().int().nonnegative(), quality: z.enum(["exact", "estimate"]), at: Iso })
    .nullable()
    .default(null),
  /** 压缩后还没补发的那次压缩的编号，补发完清空（m5-spec 2.12）。 */
  reseedPending: z.string().nullable().default(null),
  /** 大脑代数，从 0 起，只增（dot.session.bind）。Dot 的 MCP 命令编号里有它（m5-spec 2.5）。 */
  brainGeneration: z.number().int().nonnegative().default(0),
});
export type DotSession = z.infer<typeof DotSession>;

/** 会话的里程碑 5 字段在新会话上的初值（API 大脑）。新建 DotSession 的地方展开它，外部大脑由 A 块改写。 */
export function newSessionBrainFields(): Pick<
  DotSession,
  "brain" | "nativeThreadId" | "nativeThreadPending" | "contextWindow" | "autoCompactLimit" | "baseOverheadTokens" | "usage" | "reseedPending" | "brainGeneration"
> {
  return {
    brain: { kind: "api" },
    nativeThreadId: null,
    nativeThreadPending: false,
    contextWindow: null,
    autoCompactLimit: null,
    baseOverheadTokens: null,
    usage: null,
    reseedPending: null,
    brainGeneration: 0,
  };
}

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
  /** Metadata only: replies that consumed an approved summary never seed future model history. */
  managedSummaryVersion: z.int().nonnegative().optional(),
  managedSummarySource: z.string().regex(/^[a-f0-9]{64}$/).optional(),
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
  // ---- 里程碑 5（m5-spec 2.15、6.1）。API 大脑是 measured；老事件为 null。 ----
  costSource: E.CostSource.nullable().default(null),
});
export type DotTurn = z.infer<typeof DotTurn>;

export const Delivery = z.object({
  managed: ManagedBinding.optional(),
  id: z.string(),
  dotId: z.string(),
  sessionId: z.string().nullable(),
  status: E.DeliveryStatus,
  kind: E.DeliveryKind,
  source: E.DeliverySource,
  /** 仅平台写入；旧投递未记录时不能作为自动审批的用户授权依据。 */
  userInputSource: z.enum(["user", "client"]).optional(),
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
  managed: StepRecord.optional(),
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

/** 任务单的花费预算（m5-spec 6.7）。warned、reached 记"到 80%""到 100%"的提醒发过没有（每个任务单一次）。 */
export const WorkOrderBudget = z.object({
  costUsd: z.number().min(0.01).nullable().default(null),
  warned: z.boolean().default(false),
  reached: z.boolean().default(false),
});
export type WorkOrderBudget = z.infer<typeof WorkOrderBudget>;

export const WorkOrder = z.object({
  managed: ManagedOrder.optional(),
  executionPolicy: WorkOrderExecutionPolicy.default({mode:"off",strategy:"undecided",singleConfigHash:null,singleRuntimeId:null,singleModel:null,workflowId:null}),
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
  // ---- 里程碑 5（m5-spec 6.7）。旧事件由 upcast（M5_FIELDS）补上。 ----
  /** 花费预算：只算这个任务单下有计量的 Agent、信息搜集和自动审核，不含 Dot 自己的对话。 */
  budget: WorkOrderBudget.prefault({}),
});
export type WorkOrder = z.infer<typeof WorkOrder>;

export const OutboxMessage = z.object({
  id: z.string(),
  text: z.string(),
  mode: E.SendMode,
  from: z.enum(["dot", "user", "platform"]),
  userInputSource: z.enum(["user", "client"]).optional(),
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
  workflowId: z.string().nullable().default(null),
  workflowOperationId: z.string().nullable().default(null),
  workflowRole: z.enum(["design", "implementation", "consultation", "verification"]).nullable().default(null),
  id: z.string(),
  /** 你直接建的 Agent 为 null，直到交给某个 Dot（m2-spec 第 6 节）。为 null 时 workOrderId 也为 null。 */
  dotId: z.string().nullable(),
  workOrderId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  executionKind: z.enum(["workspace", "host"]).default("workspace"),
  /**
   * 里程碑 7（m7-spec 11.1、12.3）：Agent 在哪台服务器上跑（Machine.id），null 是本机。
   * 工作区任务从工作区推出来（冗余存一份，方便调度）；电脑任务就是 target 里给的 machineId。
   */
  machineId: z.string().nullable().default(null),
  hostEnvironment: HostEnvironment.nullable().default(null),
  nativeThreadEnvironmentGeneration: z.number().int().positive().nullable().default(null),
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
  /** 里程碑 5 加 cost_cap（花费上限）、work_order_budget（任务单预算，m5-spec 6.5、6.7）。 */
  /** 里程碑 6 加 platform_paused（全局暂停期间不开新的一轮，m6-spec 4.7 第 5 点）。 */
  /** 里程碑 7 加 machine_unavailable（服务器连不上，会话没加载、进程记录还没确认清掉，m7-spec 4.6 第 7 条）。 */
  queuedReason: z
    .enum(["concurrency", "account_limited", "workspace_not_ready", "write_lock", "spawn_approval", "cost_cap", "work_order_budget", "platform_paused", "host_environment", "host_concurrency", "host_write_lock", "workflow_stage", "machine_unavailable"])
    .nullable(),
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
  stateDir: absPath().nullable().default(null),
  /** 外部智能体估算的会话累计花费（Claude 的 total_cost_usd，m4-spec 5.8）。别家为 null。 */
  costUsd: z.number().nullable().default(null),
  /** 远端 Claude 这一代会话实际使用的登录方式。 */
  remoteCostSource: z.enum(["agent_reported", "unmetered", "unknown_auth"]).optional(),
  // ---- 里程碑 5（m5-spec 5.7、5.10）。旧事件由 upcast（M5_FIELDS）补上。 ----
  /**
   * 注入给这个 Agent 的汇报服务叫什么。M5 之前开的会话是 opendots（老数据默认），恢复时保留原名；开新会话才用
   * AGENT_MCP_SERVER_NAME（m5-spec 5.10 第 1 点）。
   */
  reportServerName: z.string().default("opendots"),
  /** 外部程序令牌新建的 Agent 记令牌编号（m5-spec 5.7）。 */
  createdViaTokenId: z.string().nullable().default(null),
  // ---- 里程碑 6（m6-spec 4.7 第 5 点） ----
  /**
   * 全局暂停期间你直接对它做了事（你发消息、你回答它的提问、你新建它）：记下当时那一次暂停的编号（PlatformPause.pauseId）。
   * 和现在的编号相同时，下一次开一轮（或插话）照常放行，放行一次就清掉；别的情况都等继续以后。
   */
  userActedInPause: z.string().nullable().optional(),
  // ---- 里程碑 7（m7-spec 8.3，D-349） ----
  /**
   * 你在网页上直接新建它时，这台服务器上 Codex 的沙箱已经探测成"用不了"（提交表单就是认了这条风险）。
   * 只有这种不另要批写明风险的卡片；新建时还没探测完、后来才探测成"用不了"的，照样要你批。
   */
  noSandboxRiskAccepted: z.boolean().optional(),
  managedReserveUsd: z.number().positive().optional(),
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

/** 外部智能体一轮的花费（m5-spec 6.2）。 */
export const AgentSpend = z.object({
  /** 只增；不比已有的大就忽略。 */
  seq: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  cacheWrite1hTokens: z.number().int().nonnegative(),
  model: z.string().nullable(),
  /** 单价未知时为 null（m5-spec 6.8）。 */
  costUsd: z.number().nonnegative().nullable(),
  /** 内置轻量助手在平台内按 pi-ai 用量记 measured（D-357、spec 13.8）；外部智能体记其余来源。 */
  source: E.CostSource,
  /** 用的哪份单价：目录编号或条目编号。 */
  priceRef: z.string().nullable(),
  /** 这一轮正常结束时记的为 true。 */
  complete: z.boolean(),
  /**
   * 这一轮里单价未知的模型（m5-spec 6.8；审查 C-MONEY-3）：同一轮里有的模型有单价、有的没有时，有单价的照常算进 costUsd，
   * 没单价的记在这里（每个模型通知一次 price_unknown，网页标"单价未知"）。整轮都没单价时 costUsd 为 null，这里列出读到的模型。
   * 没有这个字段或为空：都查到了单价（或者读不出模型名）。
   */
  unpricedModels: z.array(z.string()).optional(),
});
export type AgentSpend = z.infer<typeof AgentSpend>;

export const AgentTurn = z.object({
  id: z.string(),
  agentId: z.string(),
  ordinal: z.number().int().nonnegative(),
  kind: z.enum(["brief", "message", "followup", "limit_resume", "answer"]),
  status: E.AgentTurnStatus,
  nativeTurnId: z.string().nullable(),
  /** Native terminal evidence is audit-only after stop/restart; never resumes a turn. */
  recoveryNative: z.object({ nativeTurnId: z.string(), status: z.enum(["completed", "interrupted", "failed"]),
    generation: z.int().nonnegative(), at: Iso, conflict: z.literal(true).optional() }).optional(),
  /** 这一轮发给 Agent 的消息。 */
  input: z.string(),
  /** 附在这一轮前面的、用新消息回答的提问（D-155），这一轮开始后转为 resolved。 */
  answerRequestIds: z.array(z.string()).default([]),
  checkpointCommit: z.string().nullable(),
  checkpointError: z.string().nullable(),
  /** 重启或进程退出后不会进入 finishing/stopping，单独记录待核对的检查点。 */
  recoveryCheckpointEffectId: z.string().optional(),
  /** 启动中失联会递增 Agent 代次。核对原进程必须使用排入恢复检查点时的代次。 */
  recoveryGeneration: z.number().int().nonnegative().optional(),
  /** 停止中早于进程退出返回的轮次提交。仅供清理后的停止检查点重新核对。 */
  pendingTurnCommit: z.string().min(1).optional(),
  /** 断线或停止打断了平台收尾。即使有成功汇报或随后拿到检查点，也不能替代未完成的检查。 */
  finishLost: z.literal(true).optional(),
  /** 收尾或停止检查点确认没有改动、没有排除文件且与已知基线一致时的 HEAD。老记录缺失时保持未核实。 */
  checkpointUnchangedHead: z.string().min(1).optional(),
  report: Report.nullable(),
  /** 汇报全文超过约 8000 字时存成的文件（4.7）。 */
  reportFile: absPath().nullable(),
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
  // ---- 里程碑 5（m5-spec 6.2）。旧事件由 upcast（M5_FIELDS）补上。 ----
  /** 这一轮开始时 Agent 属于哪个 Dot、哪张任务单。之后换了归属，这一轮仍算在原来那里。 */
  dotId: z.string().nullable().default(null),
  workOrderId: z.string().nullable().default(null),
  /** 这一轮的累计花费（agent.spend.record 替换，不累加）。 */
  spend: AgentSpend.nullable().default(null),
  costReview: z.object({ costUsd: z.number().nonnegative(), evidence: z.string(), at: Iso,
    priorSeq: z.number().int().nonnegative().nullable(),
    /** 代理独立累计读数。它可能与已核账金额重叠，不能直接相加。 */
    proxyBase: AgentSpend.optional() }).optional(),
  /** 自报花费的起点与本轮最后一次有效读数。记账完成时一起清除，老轮次没有起点就不推算。 */
  reportedCost: z.object({
    startUsd: z.number().nonnegative(),
    lastUsd: z.number().nonnegative().nullable(),
    source: z.enum(["agent_reported", "unmetered", "unknown_auth"]),
    model: z.string().nullable(),
  }).optional(),
  // ---- 里程碑 6（m6-spec 4.7 第 2 点） ----
  /** 这一轮被全局暂停打断（platform.pause 记下）。以打断结束又没交汇报时，平台给 Dot 写一条说明；不写"你中断了"。 */
  interruptedBy: z.enum(["platform"]).optional(),
});
export type AgentTurn = z.infer<typeof AgentTurn>;

export const FileChange = z.object({
  path: z.string(),
  kind: z.enum(["add", "delete", "update"]),
  added: z.number().int().nullable(),
  removed: z.number().int().nullable(),
});

/** tool_call 条目的工具（m2-spec 2.2）。OpenDots 自己注入的报告服务 server 写注入时的名字（Agent.reportServerName）。 */
export const ItemTool = z.object({ server: z.string().nullable(), name: z.string() });
export type ItemTool = z.infer<typeof ItemTool>;
/**
 * M5 之前 OpenDots 自己注入的报告服务在 ItemTool.server 里的名字（m2-spec 2.2）。M5 起新会话叫 AGENT_MCP_SERVER_NAME，
 * 判断"是不是平台的汇报服务"一律和 Agent.reportServerName 比（m5-spec 5.10）。
 */
export const OPENDOTS_TOOL_SERVER = "opendots";

// ---------- 平台的 MCP 服务名（m5-spec 5.10 第 1 点、13.3） ----------
/** 注入给 Agent 的汇报服务。 */
export const AGENT_MCP_SERVER_NAME = "opendots_agent";
/** 注入给外部大脑的 Dot 的服务（m5-spec 2.5）。 */
export const DOT_MCP_SERVER_NAME = "opendots_dot";
/** 你终端里的小程序 opendots-mcp 的服务名（m5-spec 5.9）；平台自己不再用这个名字开新会话。 */
export const CLIENT_MCP_SERVER_NAME = "opendots";
/** 网页把这三个名字都当成平台的服务显示（m5-spec 13.3）。 */
export const PLATFORM_MCP_SERVER_NAMES: readonly string[] = [AGENT_MCP_SERVER_NAME, DOT_MCP_SERVER_NAME, CLIENT_MCP_SERVER_NAME];
/** 外部大脑看到的 Dot 工具全名（m5-spec 2.5）。Codex 的写法等 0 核对的 V2：如果和 Claude 不一样，只改这里。 */
export function dotMcpToolName(tool: string): string {
  return `mcp__${DOT_MCP_SERVER_NAME}__${tool}`;
}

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
  cwd: absPath().nullable(),
  exitCode: z.number().int().nullable(),
  /** 输出的最后约 50 行（D-145）。 */
  outputTail: z.string().nullable(),
  outputFile: absPath().nullable(),
  files: z.array(FileChange).nullable(),
  requestId: z.string().nullable(),
  createdAt: Iso,
  updatedAt: Iso,
  /** tool_call 条目的工具（m2-spec 2.2）；别的条目为 null。 */
  tool: ItemTool.nullable().default(null),
});
export type Item = z.infer<typeof Item>;

export const ApprovalReviewUsage = z.object({
  input: z.number().int().nonnegative(), output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(), cacheWrite: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
});
export type ApprovalReviewUsage = z.infer<typeof ApprovalReviewUsage>;
/** manual 仅兼容旧审核输出；新审核只产生 allow_once 或 deny。 */
export const ApprovalReviewVerdict = z.object({
  decision: z.enum(["allow_once", "deny", "manual"]),
  reason: z.string().trim().min(1).max(2000),
}).strict();
export const ApprovalReviewAudit = z.object({
  /** 旧记录缺省为 independent；原生决定不产生平台独立模型账单。 */
  source: z.enum(["independent", "native_codex", "native_claude", "platform"]).optional(),
  /** manual 保留以读取历史记录；新的自动审核以允许或拒绝结束。 */
  status: z.enum(["queued", "reviewing", "allowed", "denied", "manual", "stale"]),
  model: ModelRef.nullable(),
  policyHash: z.string(), requestHash: z.string(),
  requestedAt: Iso, startedAt: Iso.nullable(), completedAt: Iso.nullable(),
  workOrderId: z.string().nullable(),
  reason: z.string(), usage: ApprovalReviewUsage.nullable(),
});
export type ApprovalReviewAudit = z.infer<typeof ApprovalReviewAudit>;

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
  answeredBy: z.enum(["user", "dot", "platform", "auto_review"]).nullable(),
  /** 独立审核记录；旧请求没有该字段，不改写其历史。 */
  autoReview: ApprovalReviewAudit.optional(),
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
  outputFile: absPath().nullable(),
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
  headCommit: z.string().optional(),
  startedAt: Iso.nullable(),
  completedAt: Iso.nullable(),
});
export type CheckRun = z.infer<typeof CheckRun>;

export const Merge = z.object({
  revokedAt: Iso.optional(),
  approval: z.object({
    mergeVersion: z.int().positive().optional(),
    revision: z.number().int().positive(), sourceCommit: z.string(), targetCommit: z.string(),
    workspaceId: z.string(), configHash: z.string(),
    checkpoints: z.array(MergeCheckpoint).min(1).max(16).optional(),
  }).optional(),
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
  checkedOutAt: absPath().nullable().default(null),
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
  /** 受限信号自己的观测时间和登录代次。普通额度回报不能延长它的有效期。 */
  limitObservation: z.object({ at: Iso, loginGeneration: z.uuid().nullable() }).optional(),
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
  /** 额外的环境变量（不含密钥）。值可能是路径，搬数据目录时按前缀改写；args 同样。 */
  env: z.record(z.string(), absPath()).default({}),
  args: z.array(absPath()).default([]),
});
export type RuntimeLevelLaunch = z.infer<typeof RuntimeLevelLaunch>;

/** 启动命令（m4-spec 2.2），只有 acp 有。 */
export const RuntimeLaunch = z.object({
  /** 可能是数据目录里装的程序（npm、uv 装的），搬数据目录时按前缀改写；args、env 的值同样（m5-spec 13.4）。 */
  command: absPath(),
  args: z.array(absPath()).default([]),
  /** 不含密钥的环境变量。 */
  env: z.record(z.string(), absPath()).default({}),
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
  configDir: absPath().nullable().default(null),
  /** claude 程序的路径；为空时用 SDK 自带的，再没有在 PATH 里找（Windows 上只认 claude.exe，npm 装的 claude.cmd 起不了）。 */
  executable: absPath().nullable().default(null),
});
export type RuntimeClaude = z.infer<typeof RuntimeClaude>;

/** 内置轻量助手条目的设置（D-356、D-357、D-361）：模型配置与两个独立的派活上限。 */
export const RuntimeBuiltin = z.object({
  /** 使用的模型与密钥（复用直接调 API 的 ModelRef 与密钥库）；为空时未配置、不能启用。 */
  model: ModelRef.nullable().default(null),
  /** 单次派活最多允许的模型请求次数（默认 60，与时长为两个独立上限，D-361）。 */
  maxModelRequests: z.number().int().positive().default(60),
  /** 单次派活最长总时长（分钟，默认 30，与请求次数为两个独立上限，D-361）。 */
  maxDurationMin: z.number().int().positive().default(30),
});
export type RuntimeBuiltin = z.infer<typeof RuntimeBuiltin>;

/** 运行时探测出的系统沙箱状态（D-358、D-360）：轻量助手按实际 bwrap 探测结果决定派活批准。 */
export const RuntimeSandboxStatus = z.object({
  mode: z.enum(["bwrap", "windows_mxc", "none"]),
  available: z.boolean(),
  reason: z.string().nullable().default(null),
});
export type RuntimeSandboxStatus = z.infer<typeof RuntimeSandboxStatus>;

/** Antigravity CLI 沙箱自检的诊断结果。历史 mode=os 只表示启动自检成功，不证明文件写入隔离。 */
export const RuntimeAntigravitySandboxStatus = z.object({
  mode: z.enum(["os", "none"]),
  available: z.boolean(),
  lastTestedAt: Iso.nullable().default(null),
  exitCode: z.number().int().nullable().default(null),
  message: z.string().nullable().default(null),
});
export type RuntimeAntigravitySandboxStatus = z.infer<typeof RuntimeAntigravitySandboxStatus>;

/** Antigravity (`agy acp`) 条目的设置。 */
export const RuntimeAntigravity = z.object({
  auth: E.AntigravityAuth.default("oauth"),
  executable: absPath().nullable().default(null),
  configDir: absPath().nullable().default(null),
  sandbox: z.boolean().default(true),
});
export type RuntimeAntigravity = z.infer<typeof RuntimeAntigravity>;

/**
 * dotToolCheck 没通过的种类（A 块收尾，网页审查 F-04）：结论和下一步按它写。
 * - extra_tools：核对跑完了，请求里多出了自带工具，也就是"自带工具关不干净"。D-308 的退路只放行这一种。
 * - dot_tools：没有多出来的，但 Dot 的工具缺了，或者关掉自带工具以后 Dot 的 MCP 工具调不通。
 * - provider：核对用的假模型提供方没有生效（或者核对线程的提供方不是假服务）；为了不把请求发到真的模型，没有跑。
 * - sandbox：核对线程的权限配置不是 Dot 要的只读配置，没有跑。
 * - not_run：没跑成：超时、被中止、出错、Codex 没发出模型请求、这一轮没有正常结束。
 * 这个字段加进来之前存下的结论没有它，照旧当"自带工具关不干净"。
 */
export const DotToolCheckFailure = z.enum(["extra_tools", "dot_tools", "provider", "sandbox", "not_run"]);
export type DotToolCheckFailure = z.infer<typeof DotToolCheckFailure>;

/**
 * Codex 条目的 dotToolCheck（m5-spec 3.3）：按你的实际 config.toml、Dot 实际的模型，在本机假 Responses 服务上核对，
 * 请求的 tools 里是否只剩 Dot 的 MCP 工具。版本、模型、配置指纹变了就重跑。
 */
export const DotToolCheck = z.object({
  version: z.string().nullable(),
  model: z.string().nullable(),
  configFingerprint: z.string(),
  ok: z.boolean(),
  /** 假服务看到的工具名。 */
  visibleTools: z.array(z.string()),
  /** 不过时的原因。 */
  message: z.string().nullable().default(null),
  /** 不过时是哪一种（见 DotToolCheckFailure）；通过的、旧的结论没有。 */
  failure: DotToolCheckFailure.optional(),
  /** failure 是 extra_tools 时多出来的自带工具。 */
  extraTools: z.array(z.string()).optional(),
  checkedAt: Iso,
});
export type DotToolCheck = z.infer<typeof DotToolCheck>;

type ToolCheckFacts = Pick<DotToolCheck, "ok" | "version" | "message" | "visibleTools"> & Partial<Pick<DotToolCheck, "failure" | "extraTools">>;

/**
 * 没通过的核对能不能靠 D-308 的退路（"我知道它可能执行只读命令"，第 16 节第 23 题）放行：只有核对跑完、多出了自带工具的
 * （没有种类的旧结论照旧放行）。没跑成、Dot 的工具不对的等于没核对过（第 3.3 节"不过或没核对过"），先重新核对。
 */
export function toolCheckAckable(c: Pick<ToolCheckFacts, "ok" | "failure">): boolean {
  return !c.ok && (c.failure === undefined || c.failure === "extra_tools");
}

/**
 * 没通过的核对写成一句话（core 拒绝、驱动不开线程、大脑卡片的如实标注都用它）：多出了自带工具的写
 * "Codex <版本> 的自带工具关不干净：<多出来的工具>"（第 3.3 节），没跑成的写"没核对成"，Dot 的工具不对的另写，后面跟原因。
 * version：结论里没记版本时用的版本。
 */
export function toolCheckProblemText(c: ToolCheckFacts, version: string | null = null): string {
  const v = c.version ?? version;
  const who = v ? `Codex ${v}` : "Codex";
  const why = c.message ?? "核对没有通过";
  switch (c.failure) {
    case undefined:
    case "extra_tools":
      return `${who} 的自带工具关不干净：${c.extraTools?.length ? c.extraTools.join("、") : c.message ?? (c.visibleTools.join("、") || "核对没有通过")}`;
    case "dot_tools":
      return `${who} 关掉自带工具以后，Dot 的工具不对：${why}`;
    default:
      return `${who} 的自带工具没核对成：${why}`;
  }
}

/** 单价（美元每百万 token，m5-spec 6.1）：条目和 API 提供方都可以填，填了就优先用它。 */
export const ModelPrice = z.object({
  inputPerM: z.number().nonnegative(),
  outputPerM: z.number().nonnegative(),
  cacheReadPerM: z.number().nonnegative(),
  cacheWritePerM: z.number().nonnegative(),
  cacheWrite1hPerM: z.number().nonnegative().optional(),
});
export type ModelPrice = z.infer<typeof ModelPrice>;

/** 最近一次检测的结果（m4-spec 2.2、第 7 节）。 */
export const RuntimeStatus = z.object({
  diagnostic: RuntimeDiagnostic.optional(),
  loginGeneration: z.uuid().optional(),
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
  /** Codex 条目的 Dot 工具核对（m5-spec 3.3）。没核对过、别的种类没有。 */
  dotToolCheck: DotToolCheck.nullable().optional(),
  /** 内置轻量助手的系统沙箱探测结果（D-358）。没探测过或非 builtin 为空，按无沙箱（保守）处理。 */
  sandbox: RuntimeSandboxStatus.nullable().optional(),
  /** Antigravity 条目的系统沙箱自检结果。 */
  antigravitySandbox: RuntimeAntigravitySandboxStatus.nullable().optional(),
});
export type RuntimeStatus = z.infer<typeof RuntimeStatus>;

/**
 * 远端条目的设置（m7-spec 8.1）：只有 source=machine 的条目有，本机条目为 null。
 * 远端条目的 modelApi、launch、claude 一律为 null，不能设；没有 API 密钥模式。
 */
export const RuntimeRemote = z.object({
  /** 服务器上 codex 或 claude 的绝对路径；为空用探测到的。 */
  executable: posixAbsPath().nullable().default(null),
  /** Codex 是 CODEX_HOME（为空用服务器默认的 ~/.codex）；Claude 是 CLAUDE_CONFIG_DIR（为空用 ~/.claude）。 */
  configDir: posixAbsPath().nullable().default(null),
  /** 只有 Claude 有（8.2）："读服务器上的用户设置"，开了就 settingSources: ["user"]。Codex 为 null。 */
  readUserSettings: z.boolean().nullable().default(null),
});
export type RuntimeRemote = z.infer<typeof RuntimeRemote>;

/** 智能体条目（m4-spec 2.2，D-356）：外部智能体或内置轻量助手加一套认证/配置，也是一个账号。 */
export const AgentRuntime = z.object({
  /** 内置的 rt:codex、rt:claude、rt:acp:deepseek-harness、rt:builtin；你加的 rt_<uuidv7>。 */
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
  builtin: RuntimeBuiltin.nullable().default(null),
  antigravity: RuntimeAntigravity.nullable().default(null),
  status: RuntimeStatus,
  createdAt: Iso,
  updatedAt: Iso,
  // ---- 里程碑 5（m5-spec 6.1）：可选的单价，填了就优先用它。 ----
  price: ModelPrice.nullable().optional(),
  // ---- 里程碑 7（m7-spec 8.1、12.3）：远端条目 rt:codex@<机器编号>、rt:claude@<机器编号>，source 是 machine。 ----
  /** 条目在哪台服务器上；本机条目为 null。 */
  machineId: z.string().nullable().default(null),
  remote: RuntimeRemote.nullable().default(null),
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
  /**
   * cgroup 路径、Job 对象名或进程组号（D-138）。
   * 远端进程是 `remote:<机器编号>:<boot id>:<助手里的容器>`（m7-spec 4.2、12.4 第 2 条，见 remoteProcessContainer）。
   */
  container: z.string(),
  status: E.ProcessStatus,
  terminateReason: E.TerminateReason.nullable(),
  /** 手动放弃远端进程只释放租约，不能证明进程树已退出。 */
  abandoned: z.literal(true).optional(),
  exitCode: z.number().int().nullable(),
  updatedAt: Iso,
  // ---- 里程碑 7（m7-spec 12.3） ----
  /** 进程在哪台服务器上；null 是本机。 */
  machineId: z.string().nullable().default(null),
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
  roots: z.array(absPath()),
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
  /**
   * 谁要求停下：你在网页上点了停止，或者它挂的任务单结束了（m2-spec 2.4）。
   * 里程碑 6 加 platform：全局暂停停下的（m6-spec 4.7 第 3 点），和你点停止走同一条路，Dot 继续以后收到"被停下"和部分结果。
   */
  stopRequestedBy: z.enum(["user", "work_order", "platform"]).nullable(),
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
  // ---- 里程碑 5（m5-spec 13.3）：谁压缩的。外部大脑自己压缩的是 brain；老数据由 upcast（M5_FIELDS）补 opendots。 ----
  by: z.enum(["opendots", "brain"]).default("opendots"),
});
export type DotCompaction = z.infer<typeof DotCompaction>;

// ---------- 里程碑 5 的新实体（m5-spec 5.1、7.1、9.6、10.5） ----------

/** 外部程序令牌（m5-spec 5.1）。令牌本身不存，只有 sha256。读接口、事件流都去掉 tokenHash。 */
export const ApiToken = z.object({
  /** tok_<uuidv7>。 */
  id: z.string(),
  /** 1～60 字，没有换行和控制字符，在没吊销的令牌里唯一。会写进 Dot 的信封。 */
  name: z.string().min(1).max(60),
  scope: E.ApiTokenScope,
  /** 过期不单独存，按 expiresAt 算。 */
  status: E.ApiTokenStatus,
  /** null 是永不过期。 */
  expiresAt: Iso.nullable(),
  createdAt: Iso,
  claimedAt: Iso.nullable(),
  revokedAt: Iso.nullable(),
  /** 令牌的 sha256（十六进制）；领取前为 null。 */
  tokenHash: z.string().nullable(),
});
export type ApiToken = z.infer<typeof ApiToken>;

const HHMM = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "需要 HH:MM");
/** 定时任务的时间（m5-spec 7.1）。不用 cron。 */
export const Schedule = z.discriminatedUnion("kind", [
  /** 按 timezone 解释的本地时间，比如 "2026-11-20T09:00"。 */
  z.object({ kind: z.literal("once"), at: z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/, "需要 YYYY-MM-DDTHH:MM") }),
  /** anchor 是 UTC，默认创建时间。最小间隔看 settings.schedules.minIntervalMin。 */
  z.object({ kind: z.literal("interval"), everyMinutes: z.number().int().positive(), anchor: Iso }),
  /** 1～4 个 "HH:MM"；weekdays 1=周一…7=周日，不填是每天。 */
  z.object({
    kind: z.literal("daily"),
    times: z.array(HHMM).min(1).max(4),
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
  }),
]);
export type Schedule = z.infer<typeof Schedule>;

/**
 * 命令和工具里的写法（m5-spec 7.3）：interval 的 anchor 可以不填，决策函数补成现在（命令的发出时间），存下的 Schedule 里一定有。
 * 其余和 Schedule 一样。
 */
export const ScheduleInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), at: z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/, "需要 YYYY-MM-DDTHH:MM") }),
  z.object({ kind: z.literal("interval"), everyMinutes: z.number().int().positive(), anchor: Iso.optional() }),
  z.object({
    kind: z.literal("daily"),
    times: z.array(HHMM).min(1).max(4),
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
  }),
]);
export type ScheduleInput = z.infer<typeof ScheduleInput>;

/** 定时任务（m5-spec 7.1）。编号前缀 sch。跟着 Dot 的流走。 */
export const ScheduledTask = z.object({
  id: z.string(),
  dotId: z.string(),
  /** 一行，≤120 字（D-208）。 */
  title: z.string().min(1).max(120),
  /** ≤2000 字，到点原样投给 Dot。 */
  instruction: z.string().min(1).max(2000),
  /** 指令正文是谁写的，决定投递的来源。 */
  author: z.enum(["dot", "user"]),
  /** 指令正文是经外部程序令牌写的时记令牌编号，否则 null。 */
  viaTokenId: z.string().nullable(),
  schedule: Schedule,
  /** IANA 名，创建时解析好存下。 */
  timezone: z.string(),
  /** 停机错过了怎么办。 */
  catchUp: z.enum(["once", "skip"]).default("once"),
  status: E.ScheduledTaskStatus,
  /** UTC；在决策函数里算好写进快照，重放时不重算。 */
  nextRunAt: Iso.nullable(),
  /** 改时间、暂停、恢复、触发都加一；巡检用它当 version。 */
  seq: z.number().int().nonnegative(),
  lastFiredAt: Iso.nullable(),
  lastDeliveryId: z.string().nullable(),
  firedCount: z.number().int().nonnegative(),
  missedCount: z.number().int().nonnegative(),
  createdBy: z.enum(["user", "dot"]),
  /** Dot 申请、你批准的：那条 schedule_request。 */
  requestId: z.string().nullable(),
  endsAt: Iso.nullable(),
  createdAt: Iso,
  updatedAt: Iso,
});
export type ScheduledTask = z.infer<typeof ScheduledTask>;

/**
 * 密钥库的状态（m5-spec 9.6），读模型 platform_state 的 vault 行。不含任何密钥材料。
 * reason 是最近一次变化的原因：record（升级后第一次记下）、rotate、enable_passphrase、change_passphrase、
 * disable_passphrase、recovered（崩溃恢复补记）、reset（忘了口令）等，取值由 E 块定。
 */
export const VaultState = z.object({
  mode: E.VaultMode,
  /** 主密钥编号（32 位十六进制）。 */
  keyId: z.string().nullable(),
  reason: z.string(),
  changedAt: Iso,
  rotatedAt: Iso.nullable(),
});
export type VaultState = z.infer<typeof VaultState>;

/** 数据目录的状态（m5-spec 10.5、10.7），读模型 platform_state 的 data_dir 行。 */
export const DataDirState = z.object({
  /** 现在的数据目录（规范路径）。 */
  path: absPath(),
  /** 最近一次搬家；从没搬过为 null。 */
  moveId: z.string().nullable(),
  recordedAt: Iso,
  /** 搬家留下的旧目录（网页的旧目录列表，第 10.7 节）。 */
  previous: z.array(z.object({ moveId: z.string(), path: absPath(), movedAt: Iso, deletedAt: Iso.nullable() })).default([]),
});
export type DataDirState = z.infer<typeof DataDirState>;

/**
 * 全局暂停的标记（m6-spec 4.7 第 4 点），读模型 platform_state 的 paused 行：暂停着是 {since, by}，没暂停（继续以后）是 null。
 * 由 platform.paused、platform.resumed 两个事件投影，重启后照旧。
 */
export const PlatformPause = z.object({
  since: Iso,
  /** 从哪里点的暂停。 */
  by: E.PlatformPauseVia,
  /**
   * 这一次暂停的编号（C 块）：每次点暂停（包括已经暂停着再点）都换成那条命令的编号，since、by 不变，只给显示用。
   * 暂停期间你直接对 Agent 做的事记下它（Agent.userActedInPause），排队判断只认编号相同的，不比时间（墙上时钟往回调、同一毫秒都不会判错）。
   * 没有这一项的（手写的旧标记）不放行任何操作。
   */
  pauseId: z.string().optional(),
});
export type PlatformPause = z.infer<typeof PlatformPause>;
