// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { BotCard, BotEvent, BotPlatform, CommandBody } from "@opendots/contracts";
import { openDatabase } from "../db/database.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { fx } from "../store/fixtures.ts";
import { createMessaging, type Binding, type BotDeps } from "./service.ts";
import { cardText, type Endpoint, type Hooks, type Receipt } from "./transport.ts";
import { decisionHint, requestReference } from "./references.ts";

const mock = vi.hoisted(() => ({ hooks: new Map<string, Hooks>(),
  cards: [] as { event: BotEvent; card: BotCard; id: string }[],
  results: [] as Receipt["state"][],
  make: (config: Endpoint) => ({
    capabilities: { format: "text", stream: null, edit: config.platform === "telegram", menu: "commands",
      buttons: config.features.buttons, activePush: false, maxLength: 1600,
      replyMs: config.platform === "qq" ? 300_000 : null, minFrameMs: 0 },
    listen: async (hooks: Hooks) => { mock.hooks.set(config.platform, hooks); hooks.ready(true, "offline"); },
    ack: async () => {},
    send: async (event: BotEvent, card: BotCard, _signal: AbortSignal, _edit?: string, visible = () => true) => {
      if (!visible()) return { state: "expired" };
      const state = mock.results.shift() ?? "sent";
      if (state !== "sent") return { state };
      const id = "message-" + (mock.cards.length + 1);
      mock.cards.push({ event, card, id });
      return { state, id, buttons: config.features.buttons, ...(config.platform === "qq" && { index: "ref-" + id }) };
    },
  }),
}));
vi.mock("./telegram.ts", () => ({ telegram: (config: Endpoint) => mock.make(config) }));
vi.mock("./qq.ts", () => ({ qq: (config: Endpoint) => mock.make(config) }));

function fixture(platform: BotPlatform) {
  mock.cards.length = 0; mock.results.length = 0; mock.hooks.clear();
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db), projector = new Projector(db);
  projector.upsert("dots", fx.dot({ id: "dot-a", name: "获准负责人", currentSessionId: null }));
  projector.upsert("dots", fx.dot({ id: "dot-b", name: "无权负责人", currentSessionId: null }));
  const request = fx.request({ id: "request-a", dotId: "dot-a", agentId: null, kind: "dot_question",
    title: "选择报告格式", body: "原问题：需要什么报告？", options: [{ id: "brief", label: "简报" }] });
  projector.upsert("requests", request);
  projector.upsert("requests", { ...request, id: "request-b", dotId: "dot-b", title: "不可泄漏的待办", body: "不可泄漏的正文" });
  const binding: Binding = { platform, botId: "123", enabled: true, account: "owner", allow: ["dot-a"], defaultDot: "dot-a",
    secretName: "od-private-bot." + platform + "." + "a".repeat(32), epoch: randomUUID(), since: 0,
    features: { markdown: false, stream: false, buttons: platform === "telegram", template: "" } };
  db.exec("CREATE TABLE private_bots(platform TEXT PRIMARY KEY, config TEXT NOT NULL)");
  db.run("INSERT INTO private_bots VALUES(?,?)", platform, JSON.stringify(binding));
  const submitGuarded = vi.fn(async (envelope: { body: CommandBody }, guard: () => boolean) => {
    if (!guard()) return { status: "rejected", code: "forbidden" };
    const body = envelope.body;
    if (body.type === "work_order.control" && body.payload.action === "pause") {
      const order = store.get("workOrders", body.payload.workOrderId)!;
      projector.upsert("workOrders", { ...order, managed: { ...order.managed!, paused: true, revision: order.managed!.revision + 1 } });
    }
    if (body.type === "request.respond") {
      const current = store.get("requests", body.payload.requestId)!;
      projector.upsert("requests", { ...current, status: "answered", answeredAt: new Date().toISOString(),
        answeredBy: "user", response: { optionId: body.payload.optionId, text: body.payload.text } });
    }
    return { status: "accepted", result: null };
  });
  const chat = vi.fn(async (_dotId: string, _prompt: string) => "独立回答，不含任何原任务或其他端正文");
  const deps: BotDeps = { db, store, clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
    bus: { submitGuarded } as unknown as BotDeps["bus"], chat,
    vault: { mode: () => "passphrase", values: () => [{ name: binding.secretName, value: "offline-only" }] } as unknown as BotDeps["vault"],
    open: () => true, redact: text => text };
  const service = createMessaging(deps); service.start();
  let serial = 0;
  const send = async (text: string, extra: Partial<BotEvent> = {}) => {
    const event = { kind: "message", account: "owner", thread: "", eventId: "in-" + ++serial, at: Date.now(), text, ...extra } as BotEvent;
    const before = mock.cards.length;
    await mock.hooks.get(platform)!.accept(event);
    await new Promise<void>(resolve => setImmediate(resolve));
    return { event, message: mock.cards.slice(before).findLast(row => row.event.eventId === event.eventId) };
  };
  const act = async (label: string, from = mock.cards.at(-1)!) => {
    const button = from.card.buttons.find(b => b.label.includes(label));
    expect(button, JSON.stringify(from.card)).toBeDefined();
    return platform === "telegram" ? send("", { kind: "callback", ref: button!.ref, replyTo: from.id }) :
      send("/do " + button!.ref);
  };
  return { db, store, projector, request, binding, service, submitGuarded, chat, send, act,
    restart: () => { service.stop(); service.start(); }, close: () => { service.stop(); db.close(); } };
}

it.each(["telegram", "qq"] as const)("S4 %s 原请求引用、自然答复、文本/按键确认和双端抢答只处理一次", async platform => {
  const f = fixture(platform);
  try {
    const original = (await f.send("/inbox " + f.request.id)).message!;
    expect(f.db.get<{ target: string }>("SELECT target FROM bot_receipts WHERE message=?", original.id)?.target).toBe("request:" + f.request.id);
    const reply = (await f.send("只要简报", { replyTo: original.id })).message!;
    expect(reply.card.title).toContain("核对原待办答复");
    expect(reply.card.lines).toContain("本次答复 · 只要简报");
    expect(f.submitGuarded).not.toHaveBeenCalled();
    expect(cardText(reply.card, 1600)).toContain("/do ");
    // A second entry can prepare a competing answer; only one original request remains.
    const competing = (await f.send("完整报告", { replyTo: original.id })).message!;
    await f.act("提交本次答复", reply);
    expect(f.store.get("requests", f.request.id)?.response).toMatchObject({ text: "只要简报" });
    await f.act("提交本次答复", competing);
    expect(f.submitGuarded).toHaveBeenCalledTimes(1);
    expect(mock.cards.at(-1)!.card.title).toContain("失效");
    expect(mock.cards.at(-1)!.card.lines.join(" ")).toContain("已提交答复");
    await f.send("我批准了", { replyTo: original.id });
    expect(f.submitGuarded).toHaveBeenCalledTimes(1);
    expect(mock.cards.at(-1)!.card.buttons).toHaveLength(0);
    expect(JSON.stringify(mock.cards)).not.toContain("不可泄漏");
  } finally { f.close(); }
});

it.each(["telegram", "qq"] as const)("S4 %s 普通同意只定位待办，原生审批始终回主控", async platform => {
  const f = fixture(platform);
  try {
    const located = (await f.send("我批准了")).message!;
    expect(located.card.title).toContain("普通同意尚未提交决定");
    expect(f.chat).not.toHaveBeenCalled(); expect(f.submitGuarded).not.toHaveBeenCalled();
    const native = { ...f.request, id: "native-request", kind: "agent_approval" as const, title: "原生工具批准" };
    f.projector.upsert("requests", native);
    const card = (await f.send("/inbox " + native.id)).message!;
    expect(card.card.buttons).toHaveLength(0);
    expect(card.card.lines.join(" ")).toContain("主控 → 收件箱");
    await f.send("同意", { replyTo: card.id });
    expect(f.submitGuarded).not.toHaveBeenCalled();
    expect(f.store.get("requests", native.id)?.status).toBe("pending");
    for (const input of ["如果我说我批准了会怎样？", "解释一下‘同意’", "他说我批准了"]) expect(decisionHint(input)).toBe(false);
  } finally { f.close(); }
});

it.each(["telegram", "qq"] as const)("S4 %s 重启不恢复原按钮，引用按权重查；旧话题和旧绑定不能接续", async platform => {
  const f = fixture(platform);
  try {
    const card = (await f.send("/inbox " + f.request.id)).message!;
    const answer = card.card.buttons.find(b => b.label.startsWith("回答"))!;
    f.restart();
    await f.send("", { kind: "callback", ref: answer.ref, replyTo: card.id });
    expect(mock.cards.at(-1)!.card.title).toContain("失效");
    expect(mock.cards.at(-1)!.card.buttons).toHaveLength(0);
    expect(f.submitGuarded).not.toHaveBeenCalled();
    const fresh = (await f.send("简报即可", { replyTo: card.id })).message!;
    expect(fresh.card.title).toContain("核对原待办答复");
    await f.send("简报即可", { replyTo: card.id, thread: "other-topic" });
    expect(mock.cards.at(-1)!.card.title).toContain("无法确认引用");
    const changed = { ...f.request, body: "新版问题：请重新核对" };
    f.projector.upsert("requests", changed);
    await f.send("简报即可", { replyTo: card.id });
    expect(mock.cards.at(-1)!.card.title).toContain("原卡已变化");
    expect(mock.cards.at(-1)!.card.buttons).toHaveLength(0);
    const cfg = JSON.parse(f.db.get<{ config: string }>("SELECT config FROM private_bots WHERE platform=?", platform)!.config) as Binding;
    f.db.run("UPDATE private_bots SET config=? WHERE platform=?", JSON.stringify({ ...cfg, epoch: randomUUID() }), platform);
    f.restart();
    await f.send("简报即可", { replyTo: card.id });
    expect(mock.cards.at(-1)!.card.title).toContain("无法确认引用");
    expect(f.submitGuarded).not.toHaveBeenCalled();
    expect(requestReference(changed)).not.toEqual(requestReference(f.request));
  } finally { f.close(); }
});

it.each(["telegram", "qq"] as const)("S4 %s 活动合并原事项待办并在撤权后隐藏列表与原卡", async platform => {
  const f = fixture(platform);
  try {
    const order = fx.workOrder({ id: "work-a", dotId: "dot-a", title: "原检查", status: "working", managed: {
      goalId: "goal-a", goalTitle: "检查目标", revision: 1, scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] } });
    f.projector.upsert("workOrders", order);
    f.projector.upsert("agents", fx.agent({ id: "agent-a", dotId: order.dotId, workOrderId: order.id }));
    f.projector.upsert("requests", { ...f.request, agentId: "agent-a" });
    const activity = (await f.send("/activity")).message!;
    expect(activity.card.lines).toContain("需要你 · 1");
    const list = (await f.act("需要你", activity)).message!;
    expect(list.card.buttons.filter(b => b.label.includes("原检查"))).toHaveLength(1);
    const pending = (await f.act("原检查", list)).message!;
    expect(pending.card.title).toContain("待办");
    expect(pending.card.buttons.some(b => b.label.startsWith("回答"))).toBe(true);
    const cfg = JSON.parse(f.db.get<{ config: string }>("SELECT config FROM private_bots WHERE platform=?", platform)!.config) as Binding;
    f.db.run("UPDATE private_bots SET config=? WHERE platform=?", JSON.stringify({ ...cfg, allow: ["dot-b"], defaultDot: "dot-b" }), platform);
    f.restart();
    const denied = (await f.send("查看", { replyTo: pending.id })).message!;
    expect(denied.card.title).toContain("无法确认当前可见引用");
    expect(JSON.stringify(denied.card)).not.toContain("原问题");
    expect(f.submitGuarded).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it.each(["telegram", "qq"] as const)("S4 %s 后台 running 仍能独立问答，原费用确认、撤权和去重保留", async platform => {
  const f = fixture(platform);
  try {
    const dot = f.store.get("dots", "dot-a")!;
    f.projector.upsert("dots", { ...dot, status: "running" });
    const preview = (await f.send("什么是缓存？")).message!;
    expect(preview.card.title).toContain("独立问答");
    expect(f.chat).not.toHaveBeenCalled();
    await f.act("确认独立问答", preview);
    await vi.waitFor(() => expect(f.chat).toHaveBeenCalledTimes(1));
    expect(f.chat.mock.calls[0]?.[1]).toBe("什么是缓存？");
    await f.act("确认独立问答", preview);
    expect(f.chat).toHaveBeenCalledTimes(1);
    expect(f.store.find("workOrders", {})).toHaveLength(0);
  } finally { f.close(); }
});

it.each(["telegram", "qq"] as const)("S4 %s 投递仅记录平台接受，排队、发送中和重启不推断用户可见", async platform => {
  const f = fixture(platform);
  try {
    expect(f.service.get(platform).view().deliveryEvidence).toBeUndefined();
    await f.send("/inbox " + f.request.id);
    expect(f.service.get(platform).view().deliveryEvidence).toEqual({ platform: "accepted", visibility: "unknown" });
    mock.results.push("unknown");
    await f.send("/inbox " + f.request.id);
    expect(f.service.get(platform).view().deliveryEvidence).toEqual({ platform: "unknown", visibility: "unknown" });
    mock.results.push("rejected");
    await f.send("/inbox " + f.request.id);
    expect(f.service.get(platform).view().deliveryEvidence).toEqual({ platform: "rejected", visibility: "unknown" });
    f.restart();
    expect(f.service.get(platform).view().deliveryEvidence).toBeUndefined();
  } finally { f.close(); }
});

it.each(["telegram", "qq"] as const)("S4 %s 按钮变更后的新卡引用新版本，旧卡不能接续", async platform => {
  const f = fixture(platform);
  try {
    f.projector.upsert("workOrders", fx.workOrder({ id: "work-a", dotId: "dot-a", title: "检查修订", status: "working", managed: {
      goalId: "goal-a", goalTitle: "检查目标", revision: 1, scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] } }));
    const status = (await f.send("/status work-a")).message!;
    const updated = (await f.act("暂停", status)).message!;
    expect(updated.card.lines.join(" ")).toContain("版本 2");
    const current = (await f.send("/status", { replyTo: updated.id })).message!;
    expect(current.card.lines.join(" ")).toContain("版本 2");
    const old = (await f.send("/status", { replyTo: status.id })).message!;
    expect(old.card.title).toContain("引用或版本不一致");
    expect(f.submitGuarded).toHaveBeenCalledTimes(1);
  } finally { f.close(); }
});
