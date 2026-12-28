// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { COMPACTION_SETTING_RANGES, DEFAULT_SETTINGS, Settings } from "../src/settings.ts";
import { EXTRA_CONFIG_FIELDS, extraPatch, extraProblem, extraRead, extraValueValid, type ExtraConfigField } from "../src/config-scalars.ts";

const fields = Object.keys(EXTRA_CONFIG_FIELDS) as ExtraConfigField[];
const originalFields = new Set([
  "patrolIntervalMin", "patrol.intervalMin", "maxConcurrentAgents", "maxConcurrentHostAgents",
  "info.maxConcurrent", "info.maxQueuedPerDot", "info.maxModelRequests", "info.maxToolCalls", "info.maxPages",
  "info.maxCharsRead", "info.maxInputTokens", "info.resultMaxChars", "workspace.initTimeoutMin", "workspace.checkTimeoutMin",
]);
const nullable = new Set<ExtraConfigField>([
  "runaway.dailyCostUsd", "approvalReview.dailyCostUsd", "info.maxCostUsd",
  "budget.dotMonthlyUsd", "budget.totalDailyUsd", "budget.totalMonthlyUsd",
]);

describe("固定标量目录", () => {
  it("穷尽现有安全标量，排除原字段、身份、路径、文本与复杂对象", () => {
    const expected: string[] = [];
    for (const [group, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (["codex", "remote", "agents"].includes(group) || value === null || typeof value !== "object" || Array.isArray(value)) continue;
      for (const [leaf, scalar] of Object.entries(value)) {
        const field = `${group}.${leaf}`;
        if (originalFields.has(field) || ["info.model", "approvalReview.model"].includes(field)) continue;
        if (scalar === null || typeof scalar === "number" || typeof scalar === "boolean" || field === "dotBrain.claudeCacheTtl") expected.push(field);
      }
    }
    expect([...fields].sort()).toEqual(expected.sort());
    expect(fields).toHaveLength(82);
    for (const field of fields) {
      expect(originalFields.has(field)).toBe(false);
      expect(field).toMatch(/^[A-Za-z]+\.[A-Za-z]+$/);
      expect(EXTRA_CONFIG_FIELDS[field].label).toBeTruthy();
      expect(EXTRA_CONFIG_FIELDS[field].unit).toBeTruthy();
      expect(EXTRA_CONFIG_FIELDS[field].impact).toBeTruthy();
      expect(EXTRA_CONFIG_FIELDS[field].hint).toBeTruthy();
    }
  });

  it("每个示例均可校验、只改固定叶子并读回，不能改写原对象", () => {
    const before = JSON.stringify(DEFAULT_SETTINGS);
    for (const field of fields) {
      const example = EXTRA_CONFIG_FIELDS[field].example;
      expect(extraValueValid(field, example), field).toBe(true);
      expect(extraProblem(field, example, DEFAULT_SETTINGS), field).toBeUndefined();
      const [group, leaf] = field.split(".");
      const patch = extraPatch(field, example);
      expect(patch).toEqual({ [group!]: { [leaf!]: example } });
      const parsed = Settings.parse(patch);
      expect(extraRead(field, parsed), field).toEqual(example);
      expect(extraRead(field, DEFAULT_SETTINGS), field).toEqual((DEFAULT_SETTINGS[group! as keyof Settings] as unknown as Record<string, unknown>)[leaf!]);
    }
    expect(JSON.stringify(DEFAULT_SETTINGS)).toBe(before);
  });

  it("字段选择不能被数组下标、祖先对象、原型或任意路径替代", () => {
    for (const field of ["info", "info.model", "providers.0.apiKeySecret", "codex.binary", "codex.windowsSandbox",
      "agents.defaultRuntime", "remote.sshProgram", "defaultOrchestrationGuide", "__proto__", "constructor", "toString",
      "info.maxCostUsd.extra", "approvalReview.model.provider", "INFO.maxCostUsd"]) {
      const bad = field as ExtraConfigField;
      expect(extraValueValid(bad, 1)).toBe(false);
      expect(extraProblem(bad, 1, DEFAULT_SETTINGS)).toBe("不支持此配置字段");
      expect(() => extraRead(bad, DEFAULT_SETTINGS)).toThrow();
      expect(() => extraPatch(bad, 1)).toThrow();
    }
  });
});

describe("类型与契约边界", () => {
  it("拒绝对象、数组、undefined、非有限数及隐式类型转换", () => {
    for (const field of fields) {
      for (const bad of [{}, [], undefined, NaN, Infinity, -Infinity]) expect(extraValueValid(field, bad), field).toBe(false);
      const current = extraRead(field, DEFAULT_SETTINGS);
      if (typeof current === "boolean") {
        expect(extraValueValid(field, true)).toBe(true);
        expect(extraValueValid(field, false)).toBe(true);
        for (const bad of ["true", "false", 0, 1, null]) expect(extraValueValid(field, bad), field).toBe(false);
      } else if (field !== "dotBrain.claudeCacheTtl") {
        for (const bad of ["1", true, false]) expect(extraValueValid(field, bad), field).toBe(false);
      }
      expect(extraValueValid(field, null), field).toBe(nullable.has(field));
    }
  });

  it("null 仅表示对应预算不设上限，不会被默认值吞掉", () => {
    for (const field of nullable) {
      expect(extraRead(field, Settings.parse(extraPatch(field, null)))).toBeNull();
      expect(extraProblem(field, null, DEFAULT_SETTINGS)).toBeUndefined();
      expect(extraValueValid(field, 0)).toBe(false);
      expect(extraValueValid(field, -1)).toBe(false);
      expect(extraValueValid(field, 0.01)).toBe(true);
    }
    expect(extraValueValid("budget.totalDailyUsd", 0.009)).toBe(false);
    // 此三项的既有 Settings 契约是 positive()，不是至少一美分。
    for (const field of ["runaway.dailyCostUsd", "approvalReview.dailyCostUsd", "info.maxCostUsd"] as const)
      expect(extraValueValid(field, 0.001)).toBe(true);
  });

  it("严格枚举只接受确切缓存时长，不能夹带自由文本", () => {
    for (const value of ["1h", "5m"]) expect(extraValueValid("dotBrain.claudeCacheTtl", value)).toBe(true);
    for (const value of ["60m", "1H", " 1h", "5m ", "auto", 1, null]) expect(extraValueValid("dotBrain.claudeCacheTtl", value)).toBe(false);
  });

  it("沿用所有压缩与记忆范围的上下界", () => {
    for (const range of COMPACTION_SETTING_RANGES) {
      const field = range.path as ExtraConfigField;
      expect(extraValueValid(field, range.min), field).toBe(true);
      expect(extraValueValid(field, range.max), field).toBe(true);
      expect(extraValueValid(field, range.min - 1), field).toBe(false);
      expect(extraValueValid(field, range.max + 1), field).toBe(false);
    }
  });

  it("尊重正整数、非负整数、小数和特定边界的差别", () => {
    for (const field of ["runaway.toolCallsPerBatch", "executor.maxAttempts", "info.fetchMaxBytes", "schedules.maxPerDot"] as const) {
      for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(extraValueValid(field, value), field).toBe(false);
      expect(extraValueValid(field, 1)).toBe(true);
    }
    expect(extraValueValid("executor.steerMergeWindowMs", 0)).toBe(true);
    expect(extraValueValid("executor.steerMergeWindowMs", 0.5)).toBe(false);
    expect(extraValueValid("watchdog.runningSilentMin", 0.1)).toBe(true);
    expect(extraValueValid("workspace.maxNewFileMB", 0.5)).toBe(true);
    expect(extraValueValid("dotBrain.idleStopMin", 0)).toBe(true);
    expect(extraValueValid("dotBrain.idleStopMin", -0.1)).toBe(false);
    expect(extraValueValid("dotBrain.codexAutoCompactFraction", 0.05)).toBe(true);
    expect(extraValueValid("dotBrain.codexAutoCompactFraction", 1)).toBe(true);
    expect(extraValueValid("dotBrain.codexAutoCompactFraction", 0.049)).toBe(false);
    expect(extraValueValid("dotBrain.codexAutoCompactFraction", 1.001)).toBe(false);
    for (const [field, min, max] of [
      ["approvalReview.timeoutSec", 5, 120], ["approvalReview.maxRequestsPerDay", 1, 10000],
      ["dots.mailMaxDepth", 1, 50], ["dots.pendingProposalsMax", 1, 20],
      ["budget.warnPercent", 1, 100], ["schedules.minIntervalMin", 15, 1440],
    ] as const) {
      expect(extraValueValid(field, min)).toBe(true);
      expect(extraValueValid(field, max)).toBe(true);
      expect(extraValueValid(field, min - 1)).toBe(false);
      expect(extraValueValid(field, max + 1)).toBe(false);
      expect(extraValueValid(field, min + 0.5)).toBe(false);
    }
  });

  it("独立审核及联网审批开关可提议，但不会静默改动相关字段", () => {
    expect(extraPatch("approvalReview.enabled", true)).toEqual({ approvalReview: { enabled: true } });
    expect(extraPatch("approvalReview.reviewSpawns", true)).toEqual({ approvalReview: { reviewSpawns: true } });
    expect(extraPatch("info.webRequiresApproval", false)).toEqual({ info: { webRequiresApproval: false } });
    for (const field of ["approvalReview.enabled", "approvalReview.reviewSpawns", "info.webRequiresApproval"] as const)
      expect(EXTRA_CONFIG_FIELDS[field].impact).toContain("本人");
  });
});

describe("与当前设置联合预检", () => {
  it("以当前值而非默认值检查两个压缩比例的大小关系", () => {
    expect(extraValueValid("usage.warnFraction", 0.99)).toBe(true);
    expect(extraProblem("usage.warnFraction", 0.99, DEFAULT_SETTINGS)).toContain("必须大于");
    expect(extraProblem("usage.hardFraction", 0.8, DEFAULT_SETTINGS)).toContain("必须大于");
    expect(extraProblem("usage.warnFraction", 0.85, DEFAULT_SETTINGS)).toBeUndefined();
    const current = Settings.parse({ usage: { warnFraction: 0.9, hardFraction: 0.99 } });
    expect(extraProblem("usage.hardFraction", 0.95, current)).toBeUndefined();
    expect(extraProblem("usage.hardFraction", 0.89, current)).toContain("必须大于");
  });

  it("未改动的旧语义问题不阻挡其他字段，恶化旧问题仍被拒绝，也允许修复", () => {
    const current = Settings.parse({ usage: { warnAbsoluteTokens: 1, warnFraction: 0.9, hardFraction: 0.8 } });
    const before = JSON.stringify(current);
    expect(extraProblem("watchdog.runningSilentMin", 2.5, current)).toBeUndefined();
    expect(extraProblem("budget.totalDailyUsd", null, current)).toBeUndefined();
    expect(extraProblem("usage.warnFraction", 0.85, current)).toContain("必须大于");
    expect(extraProblem("usage.warnFraction", 0.7, current)).toBeUndefined();
    expect(extraProblem("usage.warnAbsoluteTokens", 2, current)).toBeDefined();
    expect(extraProblem("usage.warnAbsoluteTokens", 1000, current)).toBeUndefined();
    expect(JSON.stringify(current)).toBe(before);
  });

  it("非法标量给出该字段限制；最终 Settings 结构与审核模型必填检查仍保留", () => {
    expect(extraProblem("budget.warnPercent", 101, DEFAULT_SETTINGS)).toContain("1–100");
    const blankModel = Settings.parse({ approvalReview: { model: { provider: " ", modelId: "reviewer" } } });
    expect(extraProblem("approvalReview.enabled", true, blankModel)).toContain("不能为空");
    const malformed = { ...DEFAULT_SETTINGS, budget: { ...DEFAULT_SETTINGS.budget, warnPercent: "invalid" } } as unknown as Settings;
    expect(extraProblem("notify.kindOnly", true, malformed)).toContain("Settings 契约");
  });
});
