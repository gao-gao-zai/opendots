// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用：信息搜集任务、只读的状态和运行器依赖。
import { emptyInfoUsage, Settings, type InfoTask, type ModelRef } from "@opendots/contracts";
import type { InfoEffectDeps } from "../deps.ts";
import type { Clock } from "../../types.ts";
import { FakeSink } from "../../executor/testing.ts";

export const T0 = "2026-11-16T00:00:00.000Z";

export const TEST_MODEL: ModelRef = { provider: "faux", modelId: "faux-1", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };

export function makeInfoTask(over: Partial<InfoTask> = {}): InfoTask {
  return {
    id: "inf_test1",
    dotId: "dot_1",
    workOrderId: null,
    mode: "web",
    question: "OpenDots 是什么？",
    scope: { roots: [], workspaceIds: [], paths: [] },
    status: "running",
    approvalRequestId: null,
    model: TEST_MODEL,
    limits: {
      maxModelRequests: 25,
      maxToolCalls: 50,
      maxPages: 20,
      maxCharsRead: 500_000,
      maxInputTokens: 1_500_000,
      maxCostUsd: null,
      timeoutMin: 10,
      resultMaxChars: 8000,
      fetchMaxBytes: 5_242_880,
    },
    result: null,
    failure: null,
    usage: emptyInfoUsage(),
    dedupeKey: null,
    stopRequestedBy: null,
    logFile: null,
    createdAt: T0,
    updatedAt: T0,
    startedAt: T0,
    completedAt: null,
    ...over,
  };
}

/** 只实现 get / settings 的状态。 */
export class FakeInfoStore {
  readonly rows: Record<string, Map<string, unknown>> = {};
  settingsValue: Settings;

  constructor(settings: unknown = {}) {
    this.settingsValue = Settings.parse(settings);
  }

  put(collection: string, row: { id: string }): this {
    (this.rows[collection] ??= new Map()).set(row.id, row);
    return this;
  }

  get = ((c: string, id: string) => (this.rows[c]?.get(id) as never) ?? null) as InfoEffectDeps["store"]["get"];

  settings = (): Settings => this.settingsValue;
}

export class StepClock implements Clock {
  ms = Date.parse(T0);
  now(): string {
    return new Date(this.ms).toISOString();
  }
  nowMs(): number {
    return this.ms;
  }
}

export function deterministicBytes(): (n: number) => Uint8Array {
  let seed = 11;
  return (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      out[i] = seed & 0xff;
    }
    return out;
  };
}

export { FakeSink };
