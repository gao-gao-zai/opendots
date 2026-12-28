// SPDX-License-Identifier: GPL-3.0-or-later
import type { BotView } from "@opendots/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BotDraftDifference, BotDraftImport, previewBotDraft } from "./BotDraftImport.tsx";

const view: BotView = {
  platform: "qq", botId: "123", enabled: true, configured: true, connected: true, status: "mock", account: "owner", candidate: null,
  configVersion: "11111111-1111-4111-8111-111111111111", allow: ["dot-a"], defaultDot: "dot-a",
  features: { markdown: false, buttons: false, stream: false, template: "" },
  dots: [{ id: "dot-a", name: "开发" }, { id: "dot-b", name: "测试" }],
};

it("本地预览只取允许的字段，省略字段沿用当前值且不修改原对象", () => {
  const before = JSON.stringify(view);
  const preview = previewBotDraft(JSON.stringify({ platform: "qq", botId: "456", features: { markdown: true, stream: true } }), view);
  expect(preview.expectedVersion).toBe(view.configVersion);
  expect(preview.after).toEqual({ botId: "456", allow: ["dot-a"], defaultDot: "dot-a",
    features: { markdown: true, stream: true, buttons: false, template: "" } });
  expect(JSON.stringify(preview)).not.toMatch(/owner|candidate|credential|secretName/);
  preview.after.allow.push("dot-b");
  expect(JSON.stringify(view)).toBe(before);
});

it("预览拒绝错平台、未知 Dot、继承后不合法的组合和敏感载荷，错误不回显内容", () => {
  for (const draft of [{ platform: "telegram", botId: "123" }, { platform: "qq", botId: "123", allow: ["missing"] },
    { platform: "qq", botId: "123", allow: ["dot-b"] }, { platform: "qq", botId: "123", features: { stream: true } },
    { platform: "qq", botId: "123", features: { buttons: true } }])
    expect(() => previewBotDraft(JSON.stringify(draft), view)).toThrow();
  for (const raw of ['{"platform":"qq","botId":"123","credential":"private-marker"}', '{"private-marker":', "x".repeat(16_001)]) {
    expect(() => previewBotDraft(raw, view)).toThrow();
    try { previewBotDraft(raw, view); }
    catch (error) { expect(String(error)).not.toContain("private-marker"); }
  }
  expect(() => previewBotDraft('{"platform":"qq","botId":"123"}', { ...view, configVersion: undefined })).toThrow("更新主控");
});

it("首次方案可留待人工选 Dot，差异明确原值、目标和重连解绑后果", () => {
  const empty = { ...view, configured: false, enabled: false, botId: "", allow: [], defaultDot: "", account: null };
  expect(previewBotDraft('{"platform":"qq","botId":"123"}', empty).after.allow).toEqual([]);
  const preview = previewBotDraft('{"platform":"qq","botId":"456","allow":["dot-b"],"defaultDot":"dot-b"}', view);
  const html = renderToStaticMarkup(<BotDraftDifference preview={preview} view={view} />);
  for (const text of ["123", "456", "开发", "测试", "废止旧按钮", "清除绑定", "重新邀请", "披露同意", "不代表消息已送达"])
    expect(html).toContain(text);
  expect(html).not.toContain("owner");
  const initial = renderToStaticMarkup(<BotDraftImport view={view} busy={false} clearSensitive={() => {}} apply={() => {}} />);
  expect(initial).toContain("预览方案并清空凭据与同意");
  expect(initial).not.toContain("确认差异，将方案填入表单");
  expect(initial).not.toContain('type="password"');
});
