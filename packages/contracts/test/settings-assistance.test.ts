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
