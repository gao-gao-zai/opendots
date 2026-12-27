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
  let barrier: Promise<void> | undefined;
  const chat: PrivateChat = async (_dot, prompt, _detailed, _command, signal, allowed, history = []) => {
    if (signal.aborted || !allowed()) throw new Error("not authorized");
    inputs.push({ prompt, history: history.map(pair => ({ ...pair })) });
    if (barrier) await barrier;
    if (signal.aborted || !allowed()) throw new Error("revoked while pending");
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
    block() { let release!: () => void; barrier = new Promise<void>(resolve => { release = resolve; });
      return () => { barrier = undefined; release(); }; },
    close() { dialogues(db).invalidate(); access.close(); db.close(); } };
}

for (const platform of ["telegram", "qq"] as const) it("C77 浏览器与 " + platform + " 显式双向接续，最新对话共用且每端提问仍需费用确认", async () => {
  const env = setup();
  try {
    const web = env.pair(), bot = env.bot(platform);
    await env.access.submit(web.device, randomUUID(), Intent.parse({ op: "chat", ticket: web.ticket,
      prompt: "浏览器原问题", context: "new", detailed: false, confirmed: true }));
    const first = web.manage({ action: "read" }).window!;
    expect(ChatWindow.safeParse({ ticket: web.ticket, action: "link", version: first.version }).success).toBe(false);
    const code = web.manage({ action: "link", version: first.version, confirmed: true }).code!;
    await bot.send("/chat take " + code);
    const preview = bot.cards.at(-1)!;
    expect(preview.title).toContain("双向接续");
    expect(preview.lines.join("\n")).toMatch(/当前 1 轮[\s\S]*费用[\s\S]*重启/);
    expect(JSON.stringify(preview)).not.toMatch(/浏览器原问题|回答：浏览器原问题|odchat-/);
    expect(env.inputs).toHaveLength(1);
    await bot.click("确认双向接续");
    const connected = web.manage({ action: "read" }).window!;
    expect(connected).toMatchObject({ linked: true, canShare: false });
    expect(connected.version).not.toBe(first.version);
    await bot.send("/chat > 机器人新问题");
    expect(env.inputs).toHaveLength(1);
    expect(bot.cards.at(-1)!.lines.join("\n")).toContain("可能计费");
    await bot.click("确认临时问答");
    await vi.waitFor(() => expect(bot.cards.at(-1)!.lines).toContain("回答：机器人新问题"));
    const fromBot = web.manage({ action: "read" }).window!;
    expect(fromBot.latest?.answer).toBe("回答：机器人新问题");
    await expect(env.access.submit(web.device, randomUUID(), Intent.parse({ op: "chat", ticket: web.ticket,
      prompt: "旧确认不得计费", context: connected.version, detailed: false, confirmed: true }))).rejects.toThrow();
    expect(env.inputs).toHaveLength(2);
    await env.access.submit(web.device, randomUUID(), Intent.parse({ op: "chat", ticket: web.ticket,
      prompt: "浏览器最新追问", context: fromBot.version, detailed: false, confirmed: true }));
    expect(env.inputs[2]!.history.at(-1)?.question).toBe("机器人新问题");
    await bot.send("/chat history");
    expect(bot.cards.at(-1)!.lines.join("\n")).toContain("浏览器最新追问");
    await bot.send("/chat link");
    expect(bot.cards.at(-1)!.title).toContain("不可用");
    const latest = web.manage({ action: "read" }).window!;
    expect(() => web.manage({ action: "share", version: latest.version, confirmed: true })).toThrow();
    await bot.send("/chat clear");
    expect(bot.cards.at(-1)!.lines.join("\n")).toContain("双方");
    await bot.click("确认删除问答");
    expect(web.manage({ action: "read" }).window).toBeNull();
    expect(env.inputs).toHaveLength(3);
    expect(env.store.find("workOrders", {})).toHaveLength(0);
    expect(JSON.stringify(env.db.all("SELECT * FROM console_audit"))).not.toContain("浏览器原问题");
  } finally { env.close(); }
});

for (const platform of ["telegram", "qq"] as const) it("C77 " + platform + " 发起链接到浏览器，源预览旧版本拒绝，接续后撤权使双方失效", async () => {
  const env = setup();
  try {
    const bot = env.bot(platform), web = env.pair();
    await bot.send("/chat + 机器人来源"); await bot.click("确认临时问答");
    await vi.waitFor(() => expect(bot.cards.at(-1)!.lines).toContain("回答：机器人来源"));
    await bot.send("/chat link");
    expect(bot.cards.at(-1)!.lines.join("\n")).toMatch(/独立问答权限[\s\S]*费用/);
    await bot.click("生成双向接续码");
    const code = bot.cards.at(-1)!.lines.find(line => line.startsWith("odchat-"))!;
    const preview = web.manage({ action: "inspect", code }).offer!;
    expect(preview).toMatchObject({ mode: "link", turns: 1 });
    expect(JSON.stringify(preview)).not.toContain("机器人来源");
    expect(() => web.manage({ action: "take", code, confirmed: true })).toThrow();
    expect(() => web.manage({ action: "take", code, version: randomUUID(), confirmed: true })).toThrow();
    web.manage({ action: "take", code, version: preview.version, confirmed: true });
    const version = web.manage({ action: "read" }).window!.version;
    const release = env.block();
    await bot.send("/chat > 机器人在途"); await bot.click("确认临时问答");
    expect(env.inputs).toHaveLength(2);
    await expect(env.access.submit(web.device, randomUUID(), Intent.parse({ op: "chat", ticket: web.ticket,
      prompt: "浏览器并发不得计费", context: version, detailed: false, confirmed: true }))).rejects.toThrow();
    expect(env.inputs).toHaveLength(2);
    bot.conversation.binding.allow = [];
    expect(web.manage({ action: "read" }).window).toBeNull();
    release();
    // Drain the rejected provider promise and its cancellation handler before
    // asserting a negative outcome and disposing the real SQLite connection.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(bot.cards.flatMap(card => card.lines).join("\n")).not.toContain("回答：机器人在途");
    expect(web.manage({ action: "read" }).window).toBeNull();
    expect(env.inputs).toHaveLength(2);
  } finally { env.close(); }
});

it("C77 私网授权来源变化会撤回已链接双方而不继承原凭据", async () => {
  const env = setup();
  try {
    const first = env.pair(), second = env.pair();
    await env.access.submit(first.device, randomUUID(), Intent.parse({ op: "chat", ticket: first.ticket,
      prompt: "原授权问答", context: "new", detailed: false, confirmed: true }));
    const version = first.manage({ action: "read" }).window!.version;
    const code = first.manage({ action: "link", version, confirmed: true }).code!;
    const offer = second.manage({ action: "inspect", code }).offer!;
    second.manage({ action: "take", code, version: offer.version, confirmed: true });
    first.device.maxUsd = 2;
    expect(second.manage({ action: "read" }).window).toBeNull();
    expect(first.manage({ action: "read" }).window).toBeNull();
    expect(env.inputs).toHaveLength(1);
  } finally { env.close(); }
});
