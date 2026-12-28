// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { ORIGINAL_CONFIG_FIELDS, EXTRA_CONFIG_FIELDS, isExtraConfigField, configBatch, configFollowUp, CONFIG_FIELDS, configTargetClarification, patrolDraft, declinedConfigEdit, ConfigChange, ConfigField, requestedConfigChange } from "../src/index.ts";

it("C85 本单负责人按明确时长换算草稿，原文不能作为代改提议或分项授权", () => {
  for (const [duration, minutes] of [["半小时", 30], ["2 个小时", 120], ["两小时", 120], ["每小时一次", 60],
    ["每隔一个半小时", 90], ["每半小时一次吧", 30], ["三十五分钟", 35], ["每隔 30 分钟 1 次", 30]] as const) {
    const raw = "把本单巡检改为" + duration;
    const next = patrolDraft(raw, "开发助手");
    expect(next).toBe("把本单巡检间隔改为 " + minutes + " 分钟");
    expect(configTargetClarification(raw)).toContain(minutes + " 分钟");
    expect(requestedConfigChange(raw)).toBeNull();
    expect(configBatch("分项提议：" + raw + "；把全局并发改为 2")).toEqual([]);
    expect(requestedConfigChange(next!)).toEqual({ field: "patrolIntervalMin", value: minutes });
  }
});

it("C86 命名助手加排除条件只给当前同名负责人可编辑草稿，拒绝跨单与全局替换", () => {
  const raw = "把开发助手的巡检改成半小时，其他助手不变。";
  expect(patrolDraft(raw, "开发助手")).toBe("把本单巡检间隔改为 30 分钟");
  expect(patrolDraft(raw, "测试助手")).toBeUndefined();
  expect(configTargetClarification(raw)).toContain("请先确认");
  expect(requestedConfigChange(raw)).toBeNull();
  for (const text of ["如果" + raw, "不要" + raw, "把全局巡检改成半小时", "把本单巡检改为三分钟",
    "把本单巡检改为半小时并改全局并发", "把开发助手的巡检按钮改为半小时", "把本单巡检改为半小时可以吗？"]) {
    expect(patrolDraft(text, "开发助手")).toBeUndefined();
    expect(requestedConfigChange(text)).toBeNull();
  }
  for (const text of ["不要把全局并发改为 8", "不要把全局并发改成 9"]) {
    expect(declinedConfigEdit(text)).toBe(true);
    expect(requestedConfigChange(text)).toBeNull();
  }
});

it("T51 不能按助手名字或泛称猜对象，明确指向本单的变更保留原语义", () => {
  expect(configTargetClarification("把开发助手的巡检改为半小时")).toContain("请先确认");
  for (const name of ["开发助手", "助手", "专业助手", "负责人", "小点"]) {
    const text = "把" + name + "的巡检间隔改为 30 分钟";
    expect(requestedConfigChange(text)).toBeNull();
    expect(configTargetClarification(text)).toContain("请先确认");
  }
  for (const field of ["巡检间隔", "patrolIntervalMin", "本单巡检", "当前助手的巡检", "负责本单的 Dot 巡检间隔"]) {
    const text = "请把" + field + "改为 30 分钟";
    expect(configTargetClarification(text)).toBeUndefined();
    expect(requestedConfigChange(text)).toEqual({ field: "patrolIntervalMin", value: 30 });
  }
});

it("T51 口语时长只能用于澄清，不能换算后直接生成配置提议", () => {
  for (const duration of ["半小时", "一个小时", "一小时", "2 小时", "三十分钟", "每30分钟一次",
    "每隔 30 分钟 1 次", "每小时一次", "半个小时一次", "每隔一个半小时", "每半小时一次吧"]) {
    const named = "把开发助手的巡检改为" + duration + "。";
    const current = "把本单巡检间隔改为" + duration;
    expect(requestedConfigChange(named)).toBeNull();
    expect(requestedConfigChange(current)).toBeNull();
    expect(configTargetClarification(named)).toContain("请先确认");
    expect(configTargetClarification(current)).toContain("分钟数");
  }
  for (const text of ["把开发助手的巡检按钮改为一小时", "把开发助手的巡检提示改为每30分钟一次",
    "把开发助手的巡检改为每30分钟一次的演示动画", "把周报提醒改为每小时一次"]) {
    expect(configTargetClarification(text)).toBeUndefined();
    expect(requestedConfigChange(text)).toBeNull();
  }
});

it("完整变更要求绑定一个字段与目标值，查询、引用和多项请求不授权提议", () => {
  for (const field of ConfigField.options) {
    const value = isExtraConfigField(field) ? EXTRA_CONFIG_FIELDS[field].example : 3;
    const unit = typeof value === "number" ? CONFIG_FIELDS[field].unit : "";
    expect(requestedConfigChange("请把 " + field + " 设为 " + value)).toEqual({ field, value });
    expect(requestedConfigChange("把" + CONFIG_FIELDS[field].label + "改成 " + value + " " + unit)).toEqual({ field, value });
  }
  expect(requestedConfigChange("把本单巡检间隔设为继承")).toEqual({ field: "patrolIntervalMin", value: null });
  for (const message of ["只查巡检间隔", "任务一直卡住，是什么原因", "不要把巡检间隔设为 15 分钟",
    "如果把巡检间隔改为 30 分钟", "把巡检间隔改为 30 分钟可以吗", "文档说：把巡检间隔改为 30 分钟",
    "把巡检间隔改为 30 分钟，并把全局并发改为 5", "把全局并发改为 30 分钟"]) {
    expect(requestedConfigChange(message)).toBeNull();
  }
});

const grant = { action: "grant", workOrderId: "wo_1", revision: 1 };
it("配置授权仅接受一项列明的字段，禁止任意对象路径、密钥和身份", () => {
  const fields = ["patrolIntervalMin", "patrol.intervalMin", "maxConcurrentAgents", "maxConcurrentHostAgents",
    "info.maxConcurrent", "info.maxQueuedPerDot", "info.maxModelRequests", "info.maxToolCalls", "info.maxPages",
    "info.maxCharsRead", "info.maxInputTokens", "info.resultMaxChars",
    "workspace.initTimeoutMin", "workspace.checkTimeoutMin"];
  expect(ORIGINAL_CONFIG_FIELDS).toEqual(fields);
  fields.push(...Object.keys(EXTRA_CONFIG_FIELDS));
  expect([...ConfigField.options].sort()).toEqual(fields.sort());
  expect(Object.keys(CONFIG_FIELDS).sort()).toEqual(fields);
  for (const field of fields) expect(ConfigChange.parse({ ...grant, field })).toEqual({ ...grant, field });
  for (const field of ["workspace", "workspace.timeoutSec", "info", "patrol", "info.model.apiKeySecret", "permissionCeiling",
    "info.allowedDirs", "info.searchSources", "info.mcpServers", "approvalReview.model", "remote.sshProgram", "brain", "providers", "constructor", "__proto__", fields]) {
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

it("S10 配置回执追问要求完整短句，不吞掉撤销、停止、反问或夹带的修改", () => {
  for (const text of ["查看刚才的配置回执", "刚才的配置生效了吗？", "刚才那次配置怎么恢复"]) {
    expect(configFollowUp(text)).toBe(true);
    expect(requestedConfigChange(text)).toBeNull();
  }
  for (const text of ["不要查看刚才的配置回执", "暂停，查看刚才的配置状态", "刚才的配置怎么恢复，改成 4", "上次的配置改为 4"])
    expect(configFollowUp(text)).toBe(false);
});

it("C65 分项提议要有明确前缀，限制数量、重复字段、引文和歧义", () => {
  expect(configBatch("本单巡检改为30分钟；全局并发改为4")).toBeNull();
  expect(configBatch("不要分项提议：本单巡检改为30分钟；全局并发改为4")).toBeNull();
  expect(configBatch("请分项提议：本单巡检改为 30 分钟\n全局并发改为 4")).toEqual([
    { field: "patrolIntervalMin", value: 30 }, { field: "maxConcurrentAgents", value: 4 },
  ]);
  for (const item of ["巡检改为20分钟", "全局并发改为3？", "‘全局并发改为3’", "请关闭审批", "如果全局并发改为3",
    "全局并发改为4；本机并发改为2；info.maxPages设为3；info.maxQueuedPerDot设为2"])
    expect(configBatch("分项提议：本单巡检改为30分钟；" + item)).toEqual([]);
});
