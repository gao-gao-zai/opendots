// SPDX-License-Identifier: GPL-3.0-or-later
// Offline doubles only: no network, provider, executor, browser or credentials.
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { BotCard, ConversationSuggestion } from "@opendots/contracts";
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
  const dot = fx.dot({ projectIds: [], role: "specialist", name: "离线理解负责人" });
  projector.upsert("dots", dot);
  const inputs: { prompt: string; history: readonly { question: string; answer: string }[]; understood: boolean }[] = [];
  let suggestion: ConversationSuggestion = { kind: "proposal", draft: "/pause deadbeef · 待核对草案" };
  let barrier: Promise<void> | undefined;
  const chat: PrivateChat = async (_dot, prompt, _detailed, _command, signal, allowed, history = [], onSuggestion) => {
    inputs.push({ prompt, history: history.map(pair => ({ ...pair })), understood: !!onSuggestion });
    if (barrier) await barrier;
    if (signal.aborted || !allowed()) throw Error("revoked");
    onSuggestion?.(suggestion);
    return "只提供理解与回答";
  };
  const submitGuarded = vi.fn(async () => { throw Error("unexpected execution"); });
  const plan = vi.fn(async () => { throw Error("unexpected second model call"); });
  const deps = { db, store, chat, plan, clock: { now: () => new Date().toISOString(), nowMs: Date.now },
    bus: { submitGuarded } as unknown as CommandBus, vault: { mode: () => "passphrase" } as VaultManager,
    open: () => true, redact: (s: string) => s };
  const access = new Access(deps, "离线主控"), origin = "https://offline.test";
  const target = access.info(origin).targets.find(t => t.label.includes("资料整理"))!.id;
  function pair() {
    const joined = access.join(access.issue(), "离线设备");
    const candidate = access.info(origin).candidates.find(c => c.check === joined.check)!;
    access.approve({ action: "approve", id: candidate.id, check: joined.check, targets: [target],
      permissions: ["talk"], hours: 1, maxUsd: 1 });
    const device = access.authenticate(access.claim(joined.secret)!);
    return { device, ticket: access.snapshot(device).chatDots[0]!.ticket };
  }
  function bot(platform: "telegram" | "qq") {
    let live = true;
    const conversation = new Conversation(deps, { platform, botId: "offline", enabled: true,
      account: "owner", epoch: randomUUID(), allow: [dot.id], defaultDot: dot.id, secretName: "", since: 0,
      features: { buttons: false, markdown: false, stream: false, template: "" } }, () => live, () => {});
    const cards: BotCard[] = [];
    conversation.onSend = (_event, _key, output) => {
      if (output.visible()) { cards.push(output.card); output.register(["original"]); }
    };
    const send = (text: string) => conversation.run({ kind: "message", account: "owner", text,
      at: Date.now(), thread: "private", eventId: randomUUID() }, randomUUID());
    const click = (label: string) => {
      const choice = cards.at(-1)!.buttons.find(button => button.label.includes(label));
      expect(choice, JSON.stringify(cards.at(-1))).toBeDefined();
      return send("/do " + choice!.ref);
    };
    return { cards, send, click, revoke() { live = false; } };
  }
  return { db, store, access, inputs, submitGuarded, plan, pair, bot,
    suggest(value: ConversationSuggestion) { suggestion = value; },
    block() { let release!: () => void; barrier = new Promise<void>(resolve => { release = resolve; });
      return () => { barrier = undefined; release(); }; },
    close() { dialogues(db).invalidate(); access.close(); db.close(); } };
}

it("new private pages opt in once; old clients and recovered receipts retain plain-answer semantics", async () => {
  const env = setup();
  try {
    const { device, ticket } = env.pair();
    const action = { op: "chat", ticket, prompt: "本次问题", detailed: false, confirmed: true, recover: true };
    const legacy = await env.access.submit(device, randomUUID(), Intent.parse(action));
    expect(legacy).not.toHaveProperty("suggestion");
    expect(env.inputs[0]!.understood).toBe(false);
    const id = randomUUID();
    const result = await env.access.submit(device, id, Intent.parse({ ...action, understand: true, context: "new" }));
    expect(result).toMatchObject({ reply: "只提供理解与回答", suggestion: { kind: "proposal", draft: expect.stringContaining("/pause") } });
    expect(env.access.receipt(device, id, true)).not.toHaveProperty("suggestion");
    await env.access.submit(device, id, Intent.parse({ ...action, understand: true, context: "new" }));
    expect(env.inputs).toHaveLength(2);
    const window = env.access.chatWindow(device, ChatWindow.parse({ ticket, action: "read" })).window!;
    const history = env.access.chatWindow(device, ChatWindow.parse({ ticket, action: "history", version: window.version })).history;
    expect(history).toEqual([{ question: "本次问题", answer: "只提供理解与回答" }]);
    expect(JSON.stringify(env.db.all("SELECT * FROM console_audit"))).not.toContain("本次问题");
    expect(JSON.stringify(env.db.all("SELECT * FROM console_audit"))).not.toContain("待核对草案");
    expect(env.store.find("workOrders", {})).toHaveLength(0);
    expect(env.submitGuarded).not.toHaveBeenCalled();
    expect(env.plan).not.toHaveBeenCalled();
  } finally { env.close(); }
});

it("revocation while understanding is pending exposes neither reply nor suggestion", async () => {
  const env = setup();
  try {
    const { device, ticket } = env.pair(), release = env.block();
    const pending = env.access.submit(device, randomUUID(), Intent.parse({ op: "chat", ticket,
      prompt: "普通问题", detailed: false, confirmed: true, understand: true, recover: true }));
    const rejected = expect(pending).rejects.toThrow();
    env.access.revoke(device.id); release();
    await rejected;
    expect(env.inputs).toHaveLength(1);
    expect(env.submitGuarded).not.toHaveBeenCalled();
  } finally { env.close(); }
});

for (const platform of ["telegram", "qq"] as const) it(platform + " natural understanding waits for fees and never runs model draft commands", async () => {
  const env = setup();
  try {
    const bot = env.bot(platform);
    await bot.send("你好");
    expect(env.inputs).toHaveLength(0);
    await bot.click("确认独立问答");
    await vi.waitFor(() => expect(bot.cards.at(-1)!.lines.join(" ")).toContain("AI 理解建议"));
    expect(bot.cards.at(-1)!.lines.join(" ")).toContain("/pause deadbeef");
    expect(env.inputs).toEqual([{ prompt: "你好", history: [], understood: true }]);
    await bot.click("核对新任务入口");
    expect(env.inputs).toHaveLength(1);
    expect(env.submitGuarded).not.toHaveBeenCalled();
    expect(env.plan).not.toHaveBeenCalled();
    expect(env.store.find("workOrders", {})).toHaveLength(0);
  } finally { env.close(); }
});

for (const platform of ["telegram", "qq"] as const) it(platform + " only an explicit temporary follow-up supplies previous turns", async () => {
  const env = setup();
  try {
    env.suggest({ kind: "clarify" });
    const bot = env.bot(platform);
    await bot.send("/chat + 初次问题"); await bot.click("确认临时问答");
    await vi.waitFor(() => expect(bot.cards.at(-1)!.lines.join(" ")).toContain("AI 理解建议"));
    await bot.send("/chat > 那刚才的呢"); await bot.click("确认临时问答");
    await vi.waitFor(() => expect(env.inputs).toHaveLength(2));
    expect(env.inputs[1]).toMatchObject({ history: [{ question: "初次问题", answer: "只提供理解与回答" }], understood: true });
    await vi.waitFor(() => expect(bot.cards.at(-1)!.lines.join(" ")).toContain("AI 理解建议"));
    await bot.send("/chat history");
    expect(env.inputs).toHaveLength(2);
    expect(env.submitGuarded).not.toHaveBeenCalled();
  } finally { env.close(); }
});
