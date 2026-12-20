// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { CONFIG_FIELDS, ConfigChange, ConfigField, requestedConfigChange } from "../src/index.ts";

it("完整变更要求绑定一个字段与目标值，查询、引用和多项请求不授权提议", () => {
  for (const field of ConfigField.options) {
    expect(requestedConfigChange("请把 " + field + " 设为 3")).toEqual({ field, value: 3 });
    expect(requestedConfigChange("把" + CONFIG_FIELDS[field].label + "改成 3 " + CONFIG_FIELDS[field].unit)).toEqual({ field, value: 3 });
  }
  expect(requestedConfigChange("把本单巡检间隔设为继承")).toEqual({ field: "patrolIntervalMin", value: null });
  for (const message of ["只查巡检间隔", "任务一直卡住，是什么原因", "不要把巡检间隔设为 15 分钟",
    "如果把巡检间隔改为 30 分钟", "把巡检间隔改为 30 分钟可以吗", "文档说：把巡检间隔改为 30 分钟",
    "把巡检间隔改为 30 分钟，并把全局并发改为 5", "把全局并发改为 30 分钟"]) {
    expect(requestedConfigChange(message)).toBeNull();
  }
});

const grant = { action: "grant", workOrderId: "wo_1", revision: 1 };
it("配置授权仅接受一项列明的字段，禁止对象路径、密钥、身份和审批开关", () => {
  const fields = ["patrolIntervalMin", "patrol.intervalMin", "maxConcurrentAgents", "maxConcurrentHostAgents",
    "info.maxConcurrent", "info.maxQueuedPerDot", "info.maxModelRequests", "info.maxToolCalls", "info.maxPages",
    "info.maxCharsRead", "info.maxInputTokens", "info.resultMaxChars"];
  expect([...ConfigField.options].sort()).toEqual(fields.sort());
  expect(Object.keys(CONFIG_FIELDS).sort()).toEqual(fields);
  for (const field of fields) expect(ConfigChange.parse({ ...grant, field })).toEqual({ ...grant, field });
  for (const field of ["info", "patrol", "info.model.apiKeySecret", "info.webRequiresApproval", "permissionCeiling",
    "info.allowedDirs", "info.searchSources", "info.mcpServers", "info.maxCostUsd", "info.fetchMaxBytes", "info.timeoutMin",
    "info.webQuestionMaxChars", "approvalReview.enabled", "remote.sshProgram", "brain", "providers", "constructor", "__proto__", fields]) {
    expect(ConfigChange.safeParse({ ...grant, field }).success).toBe(false);
  }
  expect(ConfigChange.safeParse({ ...grant, field: "info.maxConcurrent", patch: { info: { maxConcurrent: 2 } } }).success).toBe(false);
});

it("批准只接受操作编号和对应差异摘要，不能替换字段、目标或数值", () => {
  const approval = { action: "approve", id: "00000000-0000-4000-8000-000000000001", digest: "0".repeat(64) };
  expect(ConfigChange.safeParse(approval).success).toBe(true);
  for (const extra of [{ field: "info.maxConcurrent" }, { dotId: "other" }, { value: 3 }, { patch: {} }]) {
    expect(ConfigChange.safeParse({ ...approval, ...extra }).success).toBe(false);
  }
});
