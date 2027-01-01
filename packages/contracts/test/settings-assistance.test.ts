// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { configDraftFromText, settingsHelpTopic } from "../src/settings-assistance.ts";
describe("主控设置帮助和单项草案", () => {
  it.each(["如何配置轻量级agent？", "轻量助手", "内置 Agent", "轻量级 Agent"])("静态定位 %s", text => {
    expect(settingsHelpTopic(text)).toBe("builtin-agent");
    expect(configDraftFromText(text)).toBeUndefined();
  });
  it("明确单项草案，无工作单依赖", () => {
    expect(configDraftFromText("把 Codex 默认模型改为 gpt-6-sol")).toEqual({field:"codex.defaultModel",value:"gpt-6-sol"});
    expect(configDraftFromText("把全局并发改为 4")).toEqual({field:"maxConcurrentAgents",value:4});
    expect(configDraftFromText('{"field":"notify.budget","value":false}')).toEqual({field:"notify.budget",value:false});
  });
  it("合法指引里的禁令是值，外层否定或例子仍不能生成草案", () => {
    const edit = { field: "defaultOrchestrationGuide", value: "禁止联网，不要发布。例如只读核对配置区别。" };
    const json = JSON.stringify(edit);
    expect(configDraftFromText(json)).toEqual(edit);
    for (const prose of ["例如" + json, "不要应用" + json, json + "只是示例"])
      expect(configDraftFromText(prose)).toBeUndefined();
  });
  it.each(["先不改", "不要把全局并发改为4", "例如把全局并发改为4", "帮我写一首诗", "把本单巡检间隔改为10", '{"field":"notify.budget","value":false,"approve":true}', '{"field":"codex.binary","value":"x"}'])("拒绝不合格意向 %s", text => expect(configDraftFromText(text)).toBeUndefined());
});

describe("S7 主控口语单项预览", () => {
  it.each([
    ["请把审批提醒间隔调到半小时", "watchdog.approvalRepeatMin", 30],
    ["审批首次提醒时间改为十五分钟", "watchdog.approvalRemindMin", 15],
    ["将执行重试次数设成三次", "executor.maxAttempts", 3],
    ["全局巡检改成两小时", "patrol.intervalMin", 120],
    ["把外部大脑工具超时设为2分钟", "dotBrain.toolTimeoutSec", 120],
    ["信息搜集最多页数调至10页", "info.maxPages", 10],
    ["把定时任务最短间隔调整为半个小时吧", "schedules.minIntervalMin", 30],
    ["记忆索引最多行数设为二十一行", "memory.indexMaxLines", 21],
  ])("%s 只产生单项草案", (text, field, value) => {
    expect(configDraftFromText(String(text))).toEqual({ field, value });
  });
  it.each(["别把执行重试次数设为三次", "审批提醒设为半小时", "任务超时调至半小时",
    "把审批提醒间隔调到半小时再把全局巡检改成2小时", "假如审批提醒间隔调到半小时",
    "把执行重试次数设为三分钟", "审批提醒间隔调到61秒", "定时任务最短间隔调到十分钟",
    "“把全局巡检改成两小时”", "审批首次提醒时间调到半小时？", "记忆索引最多行数调至5001行",
    "执行重试次数设成半次", "本单巡检间隔调到两小时"])("不可生成 %s", text => expect(configDraftFromText(text)).toBeUndefined());
});
