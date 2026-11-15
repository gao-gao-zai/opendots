// SPDX-License-Identifier: GPL-3.0-or-later
// 设置（m1-spec 3.7、5.6、7.2）。都有默认值，网页上可以改。
import { z } from "zod";
import { WindowsSandboxMode } from "./enums.ts";

export const ProviderConfig = z.object({
  /** pi-ai 的供应商名。 */
  provider: z.string(),
  label: z.string(),
  baseUrl: z.string().nullable().default(null),
  apiKeySecret: z.string().nullable().default(null),
});
export type ProviderConfig = z.infer<typeof ProviderConfig>;

export const Settings = z.object({
  maxConcurrentAgents: z.number().int().positive().default(4),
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
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = Settings.parse({});
