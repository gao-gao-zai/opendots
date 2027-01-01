// SPDX-License-Identifier: GPL-3.0-or-later
// 设置（m1-spec 3.7、5.6、7.2）。都有默认值，网页上可以改。
import { z } from "zod";
import { WindowsSandboxMode } from "./enums.ts";
import { ModelPrice, ModelRef } from "./entities.ts";
import { absPath } from "./abs-path.ts";

export const ProviderConfig = z.object({
  /** pi-ai 的供应商名。 */
  provider: z.string(),
  label: z.string(),
  baseUrl: z.string().nullable().default(null),
  apiKeySecret: z.string().nullable().default(null),
  /** 里程碑 5（m5-spec 6.1）：可选的单价，填了就优先用它。 */
  price: ModelPrice.nullable().optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfig>;

/**
 * 信息搜集的搜索来源（m2-spec 4.3 第 1 条、4.6）。deepseek 是 DeepSeek 的 Search API（验收时加的）：
 * baseUrl 可选，默认 https://api.deepseek.com，可以改成别的兼容地址；密钥名必填。
 */
export const SearchSourceConfig = z.object({
  id: z.string(),
  kind: z.enum(["brave", "tavily", "searxng", "model_native", "deepseek"]),
  label: z.string(),
  baseUrl: z.string().nullable().optional(),
  apiKeySecret: z.string().nullable().optional(),
  enabled: z.boolean(),
});
export type SearchSourceConfig = z.infer<typeof SearchSourceConfig>;

/** 勾选的远程 MCP 工具（m2-spec 4.3 第 4 条）：说明或 schema 变了（hash 不同）就不提供。 */
export const McpAllowedTool = z.object({ name: z.string(), description: z.string(), inputSchema: z.unknown(), hash: z.string() });
export type McpAllowedTool = z.infer<typeof McpAllowedTool>;

export const McpServerConfig = z.object({
  id: z.string(),
  label: z.string(),
  url: z.string(),
  tokenSecret: z.string().nullable().optional(),
  allowedTools: z.array(McpAllowedTool),
  enabled: z.boolean(),
});
export type McpServerConfig = z.infer<typeof McpServerConfig>;

/** settings.schedules.minIntervalMin 的取值范围（分钟，m5-spec 7.1）。 */
export const SCHEDULE_MIN_INTERVAL_RANGE = { min: 15, max: 1440 } as const;
/** 每个 Dot 待批的定时任务申请上限（m5-spec 7.1）。 */
export const SCHEDULE_PENDING_REQUESTS_MAX = 3;

/** 模型巡检间隔的下限（分钟，m2-spec 5.2）。 */
export const PATROL_MIN_INTERVAL_MIN = 5;

/** 回复链层数上限 settings.dots.mailMaxDepth 的取值范围（D-181）。 */
export const MAIL_MAX_DEPTH_RANGE = { min: 1, max: 50 } as const;
/** 待处理的 dot_propose 上限 settings.dots.pendingProposalsMax 的取值范围（D-181）。 */
export const PENDING_PROPOSALS_MAX_RANGE = { min: 1, max: 20 } as const;

export const Settings = z.object({
  maxConcurrentAgents: z.number().int().positive().default(6),
  /** Optional project admission cap; absent preserves the existing global limit. */
  maxConcurrentAgentsPerProject: z.number().int().positive().nullable().optional(),
  maxConcurrentHostAgents: z.number().int().positive().default(1),
  runaway: z
    .object({
      toolCallsPerBatch: z.number().int().positive().default(30),
      modelRequestsPerBatch: z.number().int().positive().default(40),
      dailyCostUsd: z.number().positive().nullable().default(null),
    })
    .prefault({}),
  usage: z
    .object({
      warnAbsoluteTokens: z.number().int().positive().default(150_000),
      warnFraction: z.number().min(0).max(1).default(0.8),
      hardFraction: z.number().min(0).max(1).default(0.95),
    })
    .prefault({}),
  watchdog: z
    .object({
      intervalSec: z.number().int().positive().default(30),
      runningSilentMin: z.number().positive().default(10),
      stoppingTimeoutMin: z.number().positive().default(2),
      approvalRemindMin: z.number().positive().default(15),
      approvalRepeatMin: z.number().positive().default(30),
      blockingQuestionMin: z.number().positive().default(10),
      asyncQuestionMin: z.number().positive().default(30),
      drainCommandsMin: z.number().positive().default(2),
      finishingStuckMin: z.number().positive().default(30),
      idleCloseMin: z.number().positive().default(10),
    })
    .prefault({}),
  executor: z
    .object({
      maxAttempts: z.number().int().positive().default(5),
      steerMergeWindowMs: z.number().int().nonnegative().default(300),
    })
    .prefault({}),
  workspace: z
    .object({
      initTimeoutMin: z.number().positive().default(15),
      checkTimeoutMin: z.number().positive().default(10),
      maxNewFileMB: z.number().positive().default(50),
    })
    .prefault({}),
  codex: z
    .object({
      /** codex 可执行文件；留空自动查找，Windows 也检查本机安装位置。 */
      binary: absPath().nullable().default(null),
      /** 为空用 ~/.codex（D-166）。 */
      codexHome: absPath().nullable().default(null),
      defaultModel: z.string().nullable().default(null),
      windowsSandbox: WindowsSandboxMode.default("auto"),
    })
    .prefault({}),
  providers: z.array(ProviderConfig).default([]),
  /** 主控明确开启后才会在后台读取受支持平台的额度。 */
  quotaAutoRefresh: z.boolean().default(false),
  /** 原生审核优先；独立模型仅审核内置 Agent 工具和可选派活，不扩大平台权限。 */
  approvalReview: z.object({
    enabled: z.boolean().default(false),
    reviewSpawns: z.boolean().default(false),
    model: ModelRef.nullable().default(null),
    timeoutSec: z.number().int().min(5).max(120).default(30),
    maxRequestsPerDay: z.number().int().min(1).max(10000).default(100),
    dailyCostUsd: z.number().positive().nullable().default(1),
  }).prefault({}),
  /** 平台默认的编排指引，Dot 没有自己的时用它（3.9）。为空用内置的。 */
  defaultOrchestrationGuide: z.string().nullable().default(null),
  // ---- 里程碑 2（m2-spec 7.6） ----
  /** 模型巡检和停滞检测（m2-spec 5.2、5.3）。 */
  patrol: z
    .object({
      intervalMin: z.number().min(PATROL_MIN_INTERVAL_MIN).default(15),
      stallPatrols: z.number().int().positive().default(3),
    })
    .prefault({}),
  /** 按事件算的规则检查的阈值（m2-spec 5.4）。 */
  rules: z
    .object({
      repeatedErrorCount: z.number().int().positive().default(3),
      commandLoopCount: z.number().int().positive().default(5),
      failedTurnsCount: z.number().int().positive().default(3),
      stepAgentsWarn: z.number().int().positive().default(4),
      unacceptedHours: z.number().positive().default(2),
    })
    .prefault({}),
  /** Dot 之间的限频、总闸和上限（m2-spec 3.3、3.5）。 */
  dots: z
    .object({
      mailPerPairPerHour: z.number().int().positive().default(20),
      dotWakesPerHour: z.number().int().positive().default(30),
      workOrdersPerHour: z.number().int().positive().default(20),
      boardMaxChars: z.number().int().positive().default(12000),
      forwardedReportMaxChars: z.number().int().positive().default(8000),
      forwardedReportsMax: z.number().int().positive().default(5),
      /**
       * 回复链最多几层（m2-spec 3.5 防来回，D-181）：不是回复的为 0，回复为被回复那条加一，超过就拒绝。
       * 旧设置里没有这一项时按默认值补（外层 prefault、这里 default）。
       */
      mailMaxDepth: z.number().int().min(MAIL_MAX_DEPTH_RANGE.min).max(MAIL_MAX_DEPTH_RANGE.max).default(8),
      /** 待处理的 dot_propose 最多几条（m2-spec 3.2、3.5，D-181）。旧设置里没有时按默认值补。 */
      pendingProposalsMax: z.number().int().min(PENDING_PROPOSALS_MAX_RANGE.min).max(PENDING_PROPOSALS_MAX_RANGE.max).default(3),
    })
    .prefault({}),
  /** 信息搜集（m2-spec 4.6）。 */
  info: z
    .object({
      /** 信息搜集用的模型；为空时 info_search 报错。 */
      model: ModelRef.nullable().default(null),
      maxConcurrent: z.number().int().positive().default(3),
      maxQueuedPerDot: z.number().int().positive().default(5),
      maxModelRequests: z.number().int().positive().default(25),
      maxToolCalls: z.number().int().positive().default(50),
      maxPages: z.number().int().nonnegative().default(20),
      maxCharsRead: z.number().int().positive().default(500_000),
      maxInputTokens: z.number().int().positive().default(1_500_000),
      maxCostUsd: z.number().positive().nullable().default(null),
      timeoutMin: z.number().positive().default(10),
      resultMaxChars: z.number().int().positive().default(8000),
      fetchMaxBytes: z.number().int().positive().default(5_242_880),
      webQuestionMaxChars: z.number().int().positive().default(2000),
      webRequiresApproval: z.boolean().default(false),
      /** 只给总 Dot 的本地模式用（m2-spec 4.3 第 3 条）。 */
      allowedDirs: z.array(absPath()).default([]),
      searchSources: z.array(SearchSourceConfig).default([]),
      mcpServers: z.array(McpServerConfig).default([]),
    })
    .prefault({}),
  /** 总 Dot 的默认编排指引（m2-spec 3.4），为空用内置的。 */
  defaultChiefOrchestrationGuide: z.string().nullable().default(null),
  // ---- 里程碑 3（m3-spec 8.6）。usage 组的键名不变，只改网页上的说明（7.1）。 ----
  /** 上下文压缩（m3-spec 第 7 节）。改了下次压缩时生效。 */
  compaction: z
    .object({
      /** 保留的原文（7.6）。 */
      keepRecentTokens: z.number().int().min(0).default(20_000),
      /** 给摘要回复留的空间（7.5、7.9）。 */
      reserveTokens: z.number().int().positive().default(16_384),
      /** 存记忆那一轮最多几次模型请求、几次工具调用（7.4）。 */
      flushMaxModelRequests: z.number().int().positive().default(8),
      flushMaxToolCalls: z.number().int().positive().default(20),
      /** 带过去的用户原话总共多少字（7.6）。 */
      userMessagesMaxChars: z.number().int().min(0).default(6_000),
      summaryMaxChars: z.number().int().positive().default(30_000),
      /** 一个会话里自动压缩失败几次后不再自动压缩（7.8）。 */
      autoFailuresMax: z.number().int().positive().default(3),
      /** 一小时内自动和紧急压缩的次数上限（7.8）。 */
      maxPerHour: z.number().int().positive().default(6),
    })
    .prefault({}),
  /** 记忆和用户档案（m3-spec 第 3、4 节）。条数、字数上限对之后的写入立即生效；索引的上限下次压缩或新开会话时生效。 */
  memory: z
    .object({
      /** 记忆索引最多几行、多少字节（按 UTF-8，4.4）。 */
      indexMaxLines: z.number().int().positive().default(200),
      indexMaxBytes: z.number().int().positive().default(25_600),
      /** 一条记忆的正文最多多少字。 */
      entryMaxChars: z.number().int().positive().max(20_000).default(8_000),
      maxEntriesPerDot: z.number().int().positive().default(500),
      /** 用户档案最多多少字：每个 Dot 的每次请求都带着它。 */
      profileMaxChars: z.number().int().positive().max(20_000).default(4_000),
    })
    .prefault({}),
  // ---- 里程碑 4（m4-spec 8.1、11.1） ----
  /** 外部智能体。 */
  agents: z
    .object({
      /** agent_spawn（工具集第 4 版）、agent.create 不指定条目时用哪个（条目编号）。工具集第 3 版一律用 rt:codex。 */
      defaultRuntime: z.string().default("rt:codex"),
    })
    .prefault({}),
  // ---- 里程碑 5（m5-spec 2.17、6.4、7.1、8.2）。都有默认值，不填也能用。 ----
  /** 外部大脑的 Dot（m5-spec 2.17）。 */
  dotBrain: z
    .object({
      /** 大脑进程空闲多久停，0 不停。 */
      idleStopMin: z.number().min(0).default(30),
      /** 下发给 Codex 的自动压缩阈值占窗口的比例。 */
      codexAutoCompactFraction: z.number().min(0.05).max(1).default(0.9),
      /** 大脑等一次 MCP 工具调用的上限。 */
      toolTimeoutSec: z.number().int().positive().default(120),
      compactTimeoutSec: z.number().int().positive().default(600),
      summaryTimeoutSec: z.number().int().positive().default(300),
      claudeCacheTtl: z.enum(["1h", "5m"]).default("1h"),
      /** Claude 钩子能直接补回的上限（m5-spec 4.8）。 */
      reseedMaxChars: z.number().int().positive().default(10_000),
    })
    .prefault({}),
  /** 花费上限（m5-spec 6.4）。日上限沿用 runaway.dailyCostUsd。全部默认不设。 */
  budget: z
    .object({
      /** 每个 Dot 的月上限默认值。 */
      dotMonthlyUsd: z.number().min(0.01).nullable().default(null),
      /** 平台总的日上限。 */
      totalDailyUsd: z.number().min(0.01).nullable().default(null),
      /** 平台总的月上限。 */
      totalMonthlyUsd: z.number().min(0.01).nullable().default(null),
      warnPercent: z.number().int().min(1).max(100).default(80),
      /** 下一个周期自动恢复。 */
      autoResume: z.boolean().default(true),
      /** 到上限时打断正在跑的有计量的 Agent。 */
      interruptMetered: z.boolean().default(true),
    })
    .prefault({}),
  /** 定时任务（m5-spec 7.1）。 */
  schedules: z
    .object({
      minIntervalMin: z.number().int().min(SCHEDULE_MIN_INTERVAL_RANGE.min).max(SCHEDULE_MIN_INTERVAL_RANGE.max).default(60),
      maxPerDot: z.number().int().positive().default(10),
    })
    .prefault({}),
  /** 里程碑 7（m7-spec 14.1、第 20 节第 15 题）：连 SSH 服务器时本机这一头的设置。 */
  remote: z
    .object({
      /**
       * 本机的 ssh 程序（绝对路径）。为空时 Linux 用 PATH 里的 `ssh`，Windows 用 `%SystemRoot%\System32\OpenSSH\ssh.exe`。
       * 只能你在网页上改（CLIENT_FORBIDDEN_SETTING_PATHS 的 `remote.*`）；每次拨号时读，改了下次连接生效。
       */
      sshProgram: absPath().nullable().default(null),
    })
    .prefault({}),
  /** 网页的系统通知（m5-spec 8.2），所有浏览器共用。 */
  notify: z
    .object({
      /** 待你处理：收件箱里新出现的待处理请求。 */
      pendingRequests: z.boolean().default(true),
      dotQuestion: z.boolean().default(true),
      /** 任务单完成或失败。 */
      workOrderFinished: z.boolean().default(true),
      /** Dot 自动暂停、出错、上下文满、压缩失败、自带工具被调用。 */
      dotTrouble: z.boolean().default(true),
      budget: z.boolean().default(true),
      vault: z.boolean().default(true),
      scheduleFired: z.boolean().default(false),
      agentTurnEnded: z.boolean().default(false),
      /** 里程碑 7（m7-spec 2.6、13.2）：和服务器的连接断了、重新连上后清掉了上一次的进程。 */
      machineLink: z.boolean().default(true),
      /** 页面在前台而且有焦点时，只显示页内提示，不弹系统通知。 */
      suppressWhenFocused: z.boolean().default(true),
      /** 只显示种类，不显示正文。 */
      kindOnly: z.boolean().default(false),
    })
    .prefault({}),
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = Settings.parse({});

// ---- 压缩和记忆设置的取值范围（审查 api-1） ----

/**
 * 压缩和记忆的一项设置能填的范围。设置结构（上面的 zod）只管类型和"不小于 0、是正数"，旧数据照它读得进来；
 * 这里的范围由 settings.update 的决策函数（compactionSettingsProblems）和网页的"记忆和压缩"表单共用，
 * 只拒绝"改出来的"新问题，已经存着的旧值不挡别的修改。默认值都在范围里。
 */
export interface SettingRange {
  path: string;
  /** 说明里用的名字。 */
  label: string;
  min: number;
  max: number;
}

export const COMPACTION_SETTING_RANGES: readonly SettingRange[] = [
  // 触发点 = min(warnAbsoluteTokens, 窗口 × warnFraction)（m3-spec 7.1）：两项都很小时（比如比例 0.001、绝对值 1）
  // 和比例为 0 一样，每一轮都压缩、新会话放不下种子；硬上限的比例很小时每次请求都转紧急压缩。
  // 下限不求挡住所有"比系统提示词还小"的设法（那要看具体的 Dot），只挡明显不对的；测试和验收脚本里用到的最小值
  // （场景 78 的比例约 0.08，触发点约 5000 起）都在范围里。
  { path: "usage.warnAbsoluteTokens", label: "压缩触发点的绝对值", min: 1_000, max: 10_000_000 },
  { path: "usage.warnFraction", label: "压缩触发点的比例", min: 0.05, max: 1 },
  { path: "usage.hardFraction", label: "硬上限的比例", min: 0.05, max: 1 },
  { path: "compaction.keepRecentTokens", label: "保留的原文 token 数", min: 0, max: 2_000_000 },
  // 不知道窗口的模型按 128k 算预算（7.9）：留给回复的空间不能把它吃掉
  { path: "compaction.reserveTokens", label: "给摘要回复留的 token 数", min: 1, max: 65_536 },
  { path: "compaction.flushMaxModelRequests", label: "存记忆那一轮的模型请求上限", min: 1, max: 100 },
  { path: "compaction.flushMaxToolCalls", label: "存记忆那一轮的工具调用上限", min: 1, max: 500 },
  // 种子里的原话每次请求都带着
  { path: "compaction.userMessagesMaxChars", label: "带进新会话的用户原话字数", min: 0, max: 50_000 },
  // 摘要的格式本身就有几百字，太小的上限每次压缩都失败
  { path: "compaction.summaryMaxChars", label: "摘要的字数上限", min: 1_000, max: 200_000 },
  { path: "compaction.autoFailuresMax", label: "自动压缩连续失败的次数上限", min: 1, max: 100 },
  { path: "compaction.maxPerHour", label: "每小时压缩次数上限", min: 1, max: 120 },
  // 索引在每个 Dot 的系统提示词里
  { path: "memory.indexMaxLines", label: "索引的行数上限", min: 1, max: 5_000 },
  { path: "memory.indexMaxBytes", label: "索引的字节数上限", min: 1, max: 262_144 },
  { path: "memory.entryMaxChars", label: "每条记忆的字数上限", min: 1, max: 20_000 },
  { path: "memory.maxEntriesPerDot", label: "每个 Dot 的记忆条数上限", min: 1, max: 10_000 },
  { path: "memory.profileMaxChars", label: "用户档案的字数上限", min: 1, max: 20_000 },
];

/** 设置的一个问题：哪一项、说明。 */
export interface SettingProblem {
  path: string;
  message: string;
}

function valueAt(s: unknown, path: string): unknown {
  let cur = s;
  for (const k of path.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** 一项设置的值不在范围里时的说明；在范围里（或者不是数，交给设置结构去说）返回 null。 */
export function settingRangeProblem(r: SettingRange, v: unknown): string | null {
  if (typeof v !== "number" || Number.isNaN(v)) return null;
  if (v < r.min) return `${r.label}（${r.path}）不能小于 ${r.min}，现在是 ${v}`;
  if (v > r.max) return `${r.label}（${r.path}）不能大于 ${r.max}，现在是 ${v}`;
  return null;
}

/**
 * 压缩和记忆设置的范围和相互关系（审查 api-1）：COMPACTION_SETTING_RANGES 的每一项，加上硬上限必须大于压缩触发点
 * （不然总是先走紧急压缩、存记忆那一轮永远轮不到，m3-spec 7.1、7.9）。按 COMPACTION_SETTING_RANGES 的顺序，相互关系在最后。
 */
export function compactionSettingsProblems(s: Settings): SettingProblem[] {
  const out: SettingProblem[] = [];
  for (const r of COMPACTION_SETTING_RANGES) {
    const message = settingRangeProblem(r, valueAt(s, r.path));
    if (message) out.push({ path: r.path, message });
  }
  const { warnFraction, hardFraction } = s.usage;
  if (hardFraction <= warnFraction) {
    out.push({
      path: "usage.hardFraction",
      message: `硬上限的比例（usage.hardFraction，现在是 ${hardFraction}）必须大于压缩触发点的比例（usage.warnFraction，现在是 ${warnFraction}）`,
    });
  }
  return out;
}

// ---- 外部程序令牌不能改的设置（m5-spec 5.2、5.6 第 5 点） ----

/**
 * 管理档令牌也不能改的设置：决定跑哪个程序的、把密钥和一个地址配在一起的、审批和权限的开关。
 * 写法是设置的点路径；以 `.*` 结尾的是整组（组里任何一项都算）。settings.update 的 patch 碰到这些键，actor=client 一律
 * forbidden："这项只能在网页上改"（决策函数的入口核对，D 块）。以后加设置时要想一想归哪边。
 * Dot 的 model 里的 baseUrl、apiKeySecret、provider，以及调高 permissionCeiling，由 dot.create、dot.update 另外核对。
 */
export const CLIENT_FORBIDDEN_SETTING_PATHS: readonly string[] = [
  "approvalReview.*",
  "codex.*",
  "providers",
  "quotaAutoRefresh",
  "info.model",
  "info.searchSources",
  "info.mcpServers",
  "info.webRequiresApproval",
  "info.allowedDirs",
  // 里程碑 7（m7-spec 12.3、14.1）：全局的远端设置（本机的 ssh 程序路径，决定跑哪个程序）。
  "remote.*",
];

/** 设置的点路径（比如 "codex.binary"、"info.model"）是不是外部程序令牌不能改的（m5-spec 5.2）。 */
export function isClientForbiddenSettingPath(path: string): boolean {
  return CLIENT_FORBIDDEN_SETTING_PATHS.some((p) =>
    p.endsWith(".*") ? path === p.slice(0, -2) || path.startsWith(p.slice(0, -1)) : path === p || path.startsWith(`${p}.`),
  );
}
