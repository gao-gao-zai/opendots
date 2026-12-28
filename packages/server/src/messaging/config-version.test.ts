// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import type { BotCard, BotChange, BotEvent } from "@opendots/contracts";
import { expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { createMessaging, type Binding, type BotDeps } from "./service.ts";
import type { Hooks } from "./transport.ts";

const mock = vi.hoisted(() => ({ hooks: [] as Hooks[], cards: [] as { card: BotCard; id: string }[] }));
vi.mock("./qq.ts", () => ({ qq: () => ({
  capabilities: { format: "text", stream: null, edit: false, menu: "manual", buttons: false,
    activePush: false, maxLength: 1600, replyMs: 300_000, minFrameMs: 500 },
  listen: async (hooks: Hooks) => { mock.hooks.push(hooks); hooks.ready(true, "offline fixture"); },
  ack: async () => {},
  send: async (_event: BotEvent, card: BotCard) => {
    const id = String(mock.cards.length + 1); mock.cards.push({ card, id }); return { state: "sent", id };
  },
}) }));

function fixture() {
  mock.hooks.length = 0; mock.cards.length = 0;
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  projector.upsert("dots", fx.dot({ id: "dot-a", name: "开发" }));
  projector.upsert("dots", fx.dot({ id: "dot-b", name: "测试" }));
  const secretName = "od-private-bot.qq." + "a".repeat(32);
  const binding: Binding = { platform: "qq", botId: "123", enabled: true, account: "owner", secretName,
    allow: ["dot-a", "dot-b"], defaultDot: "dot-a", epoch: randomUUID(), since: 0,
    features: { markdown: false, buttons: false, stream: false, template: "" } };
  db.exec("CREATE TABLE private_bots(platform TEXT PRIMARY KEY, config TEXT NOT NULL)");
  db.run("INSERT INTO private_bots VALUES (?,?)", "qq", JSON.stringify(binding));
  const submitGuarded = vi.fn(async (_envelope: unknown, guard: () => boolean) => ({ status: guard() ? "accepted" : "rejected" }));
  const deps: BotDeps = { db, store, clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
    bus: { submitGuarded } as unknown as BotDeps["bus"],
    vault: { isBusy: () => false, values: () => [{ name: secretName, value: "offline-only-secret" }],
      encrypt: () => ({ ciphertext: "offline-only", nonce: "offline-only" }) } as unknown as BotDeps["vault"],
    open: () => true, redact: text => text };
  const service = createMessaging(deps);
  service.start();
  const bot = service.get("qq");
  const configure = (extra: Partial<Extract<BotChange, { action: "configure" }>> = {}) => ({
    action: "configure" as const, botId: "123", allow: ["dot-a", "dot-b"], defaultDot: "dot-a",
    features: { ...binding.features }, disclose: true as const, ...extra,
  });
  const send = async (text: string) => {
    await mock.hooks.at(-1)!.accept({ kind: "message", eventId: randomUUID(), account: "owner", thread: "", at: Date.now(), text });
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { db, bot, service, configure, submitGuarded, send, close: () => { service.stop(); db.close(); } };
}

it("配置版本防止加载后的陈旧保存和 ABA，拒绝发生在凭据写入及解绑之前", async () => {
  const f = fixture();
  try {
    const loaded = f.bot.view().configVersion!;
    await f.bot.change(f.configure({ expectedVersion: loaded, defaultDot: "dot-b" }), () => true);
    await f.bot.change(f.configure(), () => true); // Existing manual callers remain compatible.
    expect(f.bot.view().defaultDot).toBe("dot-a");
    expect(f.bot.view().account).toBe("owner");
    const before = f.bot.view().configVersion;
    await expect(f.bot.change(f.configure({ expectedVersion: loaded, credential: "offline-new-secret" }), () => true)).rejects.toThrow("配置已变化");
    expect(f.submitGuarded).not.toHaveBeenCalled();
    expect(f.bot.view().account).toBe("owner");
    expect(f.bot.view().configVersion).toBe(before);
  } finally { f.close(); }
});

it("两个重叠保存只能写一次凭据，等待保存期间不允许其他配置覆盖", async () => {
  const f = fixture();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  try {
    const loaded = f.bot.view().configVersion!;
    f.submitGuarded.mockImplementationOnce(async (_envelope, guard) => { await wait; return { status: guard() ? "accepted" : "rejected" }; });
    const first = f.bot.change(f.configure({ expectedVersion: loaded, credential: "offline-new-secret" }), () => true);
    expect(f.bot.view().enabled).toBe(false);
    expect(f.bot.view().account).toBeNull();
    await expect(f.bot.change(f.configure({ expectedVersion: loaded }), () => true)).rejects.toThrow("正在保存");
    expect(f.submitGuarded).toHaveBeenCalledTimes(1);
    release(); await first;
    expect(f.bot.view().enabled).toBe(true);
    expect(f.bot.view().account).toBeNull();
    await expect(f.bot.change(f.configure({ expectedVersion: loaded }), () => true)).rejects.toThrow("配置已变化");
  } finally { release(); f.close(); }
});

it("连接状态不改变版本，私聊默认 Dot/偏好、重连自检和重启会使旧版本失效", async () => {
  const f = fixture();
  try {
    const original = f.bot.view().configVersion!;
    mock.hooks.at(-1)!.ready(false, "暂时断线");
    mock.hooks.at(-1)!.ready(true, "已重连");
    expect(f.bot.view().configVersion).toBe(original);
    await f.send("/default dot-b");
    const setDefault = mock.cards.at(-1)!.card.buttons.find(b => b.label.includes("设为默认"))!;
    expect(setDefault).toBeDefined();
    await f.send("/do " + setDefault.ref);
    expect(f.bot.view().defaultDot).toBe("dot-b");
    expect(f.bot.view().configVersion).not.toBe(original);
    const afterDefault = f.bot.view().configVersion!;
    await f.send("/settings");
    const style = mock.cards.at(-1)!.card.buttons.find(b => b.label.includes("问答改为"))!;
    expect(style).toBeDefined();
    await f.send("/do " + style.ref);
    const confirm = mock.cards.at(-1)!.card.buttons.find(b => b.label.includes("确认修改偏好"))!;
    await f.send("/do " + confirm.ref);
    expect(f.bot.view().configVersion).not.toBe(afterDefault);
    const afterStyle = f.bot.view().configVersion!;
    await f.bot.change({ action: "check" }, () => true);
    expect(f.bot.view().configVersion).not.toBe(afterStyle);
    const beforeRestart = f.bot.view().configVersion!;
    f.service.stop(); f.service.start();
    await expect(f.service.get("qq").change(f.configure({ expectedVersion: beforeRestart }), () => true)).rejects.toThrow("配置已变化");
  } finally { f.close(); }
});
