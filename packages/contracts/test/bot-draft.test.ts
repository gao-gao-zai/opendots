// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { BotChange, BotDraft } from "../src/messaging.ts";

const draft = { platform: "qq", botId: "123", allow: ["dot-a"], defaultDot: "dot-a",
  features: { markdown: true, stream: true, buttons: true, template: "approved-template" } };

it("机器人草稿只接受严格的非敏感参数，不能成为执行请求", () => {
  expect(BotDraft.parse(draft)).toEqual(draft);
  expect(BotDraft.parse({ platform: "telegram", botId: "123" })).toEqual({ platform: "telegram", botId: "123" });
  for (const field of ["credential", "token", "AppSecret", "passphrase", "disclose", "action", "account", "challenge",
    "secretName", "epoch", "enabled", "expectedVersion", "configVersion", "__proto__"]) {
    const value = JSON.parse(JSON.stringify(draft).replace(/}$/, ',"' + field + '":"untrusted"}'));
    expect(BotDraft.safeParse(value).success, field).toBe(false);
  }
  expect(BotDraft.safeParse({ ...draft, features: { ...draft.features, credential: "untrusted" } }).success).toBe(false);
  expect(BotChange.safeParse(draft).success).toBe(false);
});

it("草稿拒绝歧义对象和平台无效组合", () => {
  for (const value of [null, [], "text", { ...draft, botId: "https://example.test" }, { ...draft, allow: ["dot-a", "dot-a"] },
    { ...draft, allow: [] }, { ...draft, defaultDot: "dot-b" }, { ...draft, features: { stream: true, markdown: false } },
    { ...draft, features: { buttons: true, markdown: false, template: "" } },
    { ...draft, features: { template: "<unreviewed>" } },
    { ...draft, platform: "telegram" }, { ...draft, platform: "telegram", features: { markdown: false } }])
    expect(BotDraft.safeParse(value).success, JSON.stringify(value)).toBe(false);
  expect(BotDraft.safeParse({ ...draft, features: { markdown: false, buttons: true, template: "approved" } }).success).toBe(true);
});

it("带版本保存与旧手工保存兼容，草稿不能代填披露确认", () => {
  const manual = { action: "configure", botId: "123", allow: ["dot-a"], defaultDot: "dot-a",
    features: draft.features, disclose: true };
  expect(BotChange.safeParse(manual).success).toBe(true);
  expect(BotChange.safeParse({ ...manual, expectedVersion: "11111111-1111-4111-8111-111111111111" }).success).toBe(true);
  expect(BotChange.safeParse({ ...manual, expectedVersion: "stale-not-a-version" }).success).toBe(false);
  expect(BotChange.safeParse({ ...manual, disclose: undefined }).success).toBe(false);
});
