// SPDX-License-Identifier: GPL-3.0-or-later
// 设置（m1-spec 3.7、5.6、7.2）。都有默认值，网页上可以改。
import { z } from "zod";
import { WindowsSandboxMode } from "./enums.ts";
import { ModelRef } from "./entities.ts";

export const ProviderConfig = z.object({
  /** pi-ai 的供应商名。 */
  provider: z.string(),
  label: z.string(),
  baseUrl: z.string().nullable().default(null),
  apiKeySecret: z.string().nullable().default(null),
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

/** 模型巡检间隔的下限（分钟，m2-spec 5.2）。 */
export const PATROL_MIN_INTERVAL_MIN = 5;

/** 回复链层数上限 settings.dots.mailMaxDepth 的取值范围（D-181）。 */
export const MAIL_MAX_DEPTH_RANGE = { min: 1, max: 50 } as const;
/** 待处理的 dot_propose 上限 settings.dots.pendingProposalsMax 的取值范围（D-181）。 */
export const PENDING_PROPOSALS_MAX_RANGE = { min: 1, max: 20 } as const;

export const Settings = z.object({
  maxConcurrentAgents: z.number().int().positive().default(6),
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
      /** codex 可执行文件；为空在 PATH 里找。 */
      binary: z.string().nullable().default(null),
      /** 为空用 ~/.codex（D-166）。 */
      codexHome: z.string().nullable().default(null),
      defaultModel: z.string().nullable().default(null),
      windowsSandbox: WindowsSandboxMode.default("auto"),
    })
    .prefault({}),
  providers: z.array(ProviderConfig).default([]),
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
      allowedDirs: z.array(z.string()).default([]),
      searchSources: z.array(SearchSourceConfig).default([]),
      mcpServers: z.array(McpServerConfig).default([]),
    })
    .prefault({}),
  /** 总 Dot 的默认编排指引（m2-spec 3.4），为空用内置的。 */
  defaultChiefOrchestrationGuide: z.string().nullable().default(null),
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = Settings.parse({});
