// SPDX-License-Identifier: GPL-3.0-or-later
// Offline in-process access and bot cards. No socket, provider, real credential or executor.
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { BotCard, ConsolePermission } from "@opendots/contracts";
import type { CommandBus } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import type { PrivateChat } from "../http/goal-preview.ts";
import { dialogues } from "../managed-context/private-dialogue.ts";
import { Conversation } from "../messaging/conversation.ts";
import type { VaultManager } from "../secrets/manager.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { Access, ChatWindow, Intent } from "./access.ts";

function setup() {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const dot = fx.dot({ projectIds: [], role: "specialist", name: "离线问答负责人" });
  projector.upsert("dots", dot);
  const inputs: { prompt: string; history: readonly { question: string; answer: string }[] }[] = [];
  const chat: PrivateChat = async (_dot, prompt, _detailed, _command, signal, allowed, history = []) => {
    if (signal.aborted || !allowed()) throw new Error("not authorized");
    inputs.push({ prompt, history: history.map(pair => ({ ...pair })) });
    return "回答：" + prompt;
  };
  const deps = { db, store, clock: { now: () => new Date().toISOString(), nowMs: Date.now }, chat,
    bus: {} as CommandBus, vault: { mode: () => "passphrase" } as VaultManager,
    open: () => true, redact: (s: string) => s };
  const access = new Access(deps, "离线主控"), origin = "https://offline.test";
  const target = access.info(origin).targets.find(t => t.label.includes("资料整理"))!.id;
  function pair(permissions: ConsolePermission[] = ["talk"]) {
    const joined = access.join(access.issue(), "离线设备");
    const candidate = access.info(origin).candidates.find(c => c.check === joined.check)!;
    access.approve({ action: "approve", id: candidate.id, check: joined.check, targets: [target],
      permissions, hours: 1, maxUsd: 1 });
    const device = access.authenticate(access.claim(joined.secret)!);
    const ticket = access.snapshot(device).chatDots[0]?.ticket ?? "not-authorized";
    const manage = (action: object) => access.chatWindow(device, ChatWindow.parse({ ticket, ...action }));
    return { device, ticket, manage };
  }
  function bot(platform: "telegram" | "qq") {
    const conversation = new Conversation(deps, { platform, botId: "offline", enabled: true,
      account: "owner", epoch: randomUUID(), allow: [dot.id], defaultDot: dot.id, secretName: "", since: 0,
      features: { buttons: false, markdown: false, stream: false, template: "" } }, () => true, () => {});
    const cards: BotCard[] = [];
    conversation.onSend = (_event, _key, output) => {
      if (output.visible()) { cards.push(output.card); output.register(["original"]); }
    };
    const send = (text: string) => conversation.run({ kind: "message", account: "owner", text,
      at: Date.now(), thread: "private", eventId: randomUUID() }, randomUUID());
    const click = (label: string) => {
      const action = cards.at(-1)!.buttons.find(button => button.label.includes(label));
      expect(action, JSON.stringify(cards.at(-1))).toBeDefined();
      return send("/do " + action!.ref);
    };
    return { conversation, cards, send, click };
  }
  return { db, store, access, dot, inputs, pair, bot,
    close() { dialogues(db).invalidate(); access.close(); db.close(); } };
}

it("C60 私网端回看和主动延长均不调用模型，确认需同一版本，明文不进入操作审计", async () => {
  const env = setup();
  try {
    const { device, ticket, manage } = env.pair();
    const question = "独立临时问题甲";
    const result = await env.access.submit(device, randomUUID(), Intent.parse({ op: "chat", ticket,
      prompt: question, context: "new", detailed: false, confirmed: true }));
    expect(result).toMatchObject({ state: "accepted", reply: "回答：" + question, chatVersion: expect.any(String), chatExpires: expect.any(Number) });
    const first = manage({ action: "read" }).window!;
    const history = manage({ action: "history", version: first.version });
    expect(history.history).toEqual([{ question, answer: "回答：" + question }]);
    expect(ChatWindow.safeParse({ ticket, action: "extend", version: first.version }).success).toBe(false);
    const extended = manage({ action: "extend", version: first.version, confirmed: true }).window!;
    expect(extended.expires - first.expires).toBe(15 * 60_000);
    expect(extended.version).not.toBe(first.version);
    expect(() => manage({ action: "extend", version: first.version, confirmed: true })).toThrow();
    expect(() => manage({ action: "history", version: first.version })).toThrow();
    expect(env.inputs).toHaveLength(1);
    expect(JSON.stringify(env.db.all("SELECT * FROM console_audit"))).not.toContain(question);
    expect(env.store.find("dotMessages", {})).toHaveLength(0);
    expect(env.store.find("workOrders", {})).toHaveLength(0);
    expect(env.store.find("agents", {})).toHaveLength(0);
  } finally { env.close(); }
});

it("C60 接收预览不返回正文，缺版本、跨设备票据或缺 talk 均不接收，源撤权清除副本", async () => {
  const env = setup();
  try {
    const source = env.pair(), destination = env.pair(), readOnly = env.pair([]);
    await env.access.submit(source.device, randomUUID(), Intent.parse({ op: "chat", ticket: source.ticket,
      prompt: "只在授权窗口内保留", context: "new", detailed: false, confirmed: true }));
    const version = source.manage({ action: "read" }).window!.version;
    const code = source.manage({ action: "share", version, confirmed: true }).code!;
    const preview = destination.manage({ action: "inspect", code });
    expect(preview.window).toBeNull();
    expect(preview.offer).toMatchObject({ turns: 1, version });
    expect(JSON.stringify(preview)).not.toContain("只在授权窗口内保留");
    expect(() => destination.manage({ action: "take", code, confirmed: true })).toThrow();
    expect(() => readOnly.manage({ action: "inspect", code })).toThrow();
    expect(() => env.access.chatWindow(destination.device, ChatWindow.parse({ ticket: source.ticket, action: "inspect", code }))).toThrow();
    const taken = destination.manage({ action: "take", code, version: preview.offer!.version, confirmed: true });
    expect(taken.window).toMatchObject({ turns: 1, canShare: false });
    expect(() => destination.manage({ action: "share", version: taken.window!.version, confirmed: true })).toThrow();
    expect(() => destination.manage({ action: "take", code, version, confirmed: true })).toThrow();
    env.access.revoke(source.device.id);
    expect(destination.manage({ action: "read" }).window).toBeNull();
    expect(env.inputs).toHaveLength(1);
  } finally { env.close(); }
});

for (const platform of ["telegram", "qq"] as const) it("C60 " + platform + " 显式延长与历史回看、预览后接续和来源撤权", async () => {
  const env = setup();
  try {
    const bot = env.bot(platform);
    await bot.send("/chat + 第一问");
    expect(env.inputs).toHaveLength(0);
    await bot.click("确认临时问答");
    await vi.waitFor(() => expect(bot.cards.at(-1)!.lines).toContain("回答：第一问"));
    await bot.send("/chat extend");
    const extendRef = bot.cards.at(-1)!.buttons[0]!.ref;
    expect(bot.cards.at(-1)!.title).toContain("延长");
    await bot.click("确认延长保留");
    await bot.send("/do " + extendRef);
    expect(bot.cards.at(-1)!.title).toContain("失效");
    await bot.send("/chat > 第二问");
    await bot.click("确认临时问答");
    await vi.waitFor(() => expect(bot.cards.at(-1)!.lines).toContain("回答：第二问"));
    expect(env.inputs[1]!.history).toEqual([{ question: "第一问", answer: "回答：第一问" }]);
    await bot.send("/chat history");
    expect(bot.cards.at(-1)!.lines.join("\n")).toMatch(/第一问[\s\S]*第二问/);
    await bot.send("/chat share");
    await bot.click("生成交接码");
    const code = bot.cards.at(-1)!.lines.find(line => line.startsWith("odchat-"))!;
    const web = env.pair();
    const preview = web.manage({ action: "inspect", code }).offer!;
    const taken = web.manage({ action: "take", code, version: preview.version, confirmed: true });
    expect(web.manage({ action: "history", version: taken.window!.version }).history).toHaveLength(2);
    expect(env.inputs).toHaveLength(2);
    bot.conversation.binding.allow = [];
    expect(web.manage({ action: "read" }).window).toBeNull();
    expect(env.store.find("workOrders", {})).toHaveLength(0);
  } finally { env.close(); }
});

for (const platform of ["telegram", "qq"] as const) it("C60 " + platform + " 接收确认不展示原文，源端变化后旧确认不可接收", async () => {
  const env = setup();
  try {
    const web = env.pair(), bot = env.bot(platform);
    await env.access.submit(web.device, randomUUID(), Intent.parse({ op: "chat", ticket: web.ticket,
      prompt: "尚未接收的来源原文", context: "new", detailed: false, confirmed: true }));
    const version = web.manage({ action: "read" }).window!.version;
    const code = web.manage({ action: "share", version, confirmed: true }).code!;
    await bot.send("/chat take " + code);
    expect(bot.cards.at(-1)!.title).toContain("接收临时问答");
    expect(bot.cards.at(-1)!.lines.join("\n")).toContain("当前 1 轮");
    expect(JSON.stringify(bot.cards)).not.toContain("尚未接收的来源原文");
    const staleRef = bot.cards.at(-1)!.buttons[0]!.ref;
    const updated = web.manage({ action: "extend", version, confirmed: true }).window!;
    await bot.send("/do " + staleRef);
    expect(bot.cards.at(-1)!.title).toContain("失效");
    await bot.send("/chat history");
    expect(bot.cards.at(-1)!.title).toContain("不可用");
    const nextCode = web.manage({ action: "share", version: updated.version, confirmed: true }).code!;
    await bot.send("/chat take " + nextCode);
    await bot.click("确认接收副本");
    await bot.send("/chat history");
    expect(bot.cards.at(-1)!.lines.join("\n")).toContain("尚未接收的来源原文");
    expect(env.inputs).toHaveLength(1);
    await bot.send("/chat share");
    expect(bot.cards.at(-1)!.title).toContain("不可用");
    web.manage({ action: "clear", version: updated.version, confirmed: true });
    await bot.send("/chat history");
    expect(bot.cards.at(-1)!.title).toContain("不可用");
  } finally { env.close(); }
});
