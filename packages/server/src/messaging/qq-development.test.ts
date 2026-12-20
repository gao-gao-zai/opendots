// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { CommandBody, type BotCard } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { expect, it, vi } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { createFaux } from "../dot/testing/faux.ts";
import { ManagedRuntime } from "../managed-context/runtime.ts";
import { ManagedContexts } from "../managed-context/store.ts";
import type { VaultManager } from "../secrets/manager.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { Conversation } from "./conversation.ts";

it("T21 开发 QQ 机器人的项目单不能借用同一 Dot 已绑定的本人私聊发言", async () => {
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const dot = fx.dot();
  const project = fx.project();
  projector.upsert("projects", project);
  projector.upsert("dots", dot);
  projector.upsert("dotSessions", fx.dotSession());
  let time = Date.parse("2026-11-16T00:00:00Z");
  const clock = { now: () => new Date(++time).toISOString(), nowMs: () => time };
  const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + "_" + randomUUID() } });
  const redact = (text: string) => text;
  const chat = new Conversation({ db, store, clock, bus, redact, open: () => true, vault: {} as VaultManager }, {
    platform: "qq", botId: "1", account: "owner", epoch: randomUUID(), since: 0, enabled: true,
    allow: [dot.id], defaultDot: dot.id, secretName: "",
    features: { buttons: false, markdown: false, stream: false, template: "" },
  }, () => true, () => {});
  const cards: BotCard[] = [];
  chat.onSend = (_event, _key, output) => {
    if (!output.visible()) return;
    cards.push(output.card);
    output.register([randomUUID()]);
  };
  const owner = (text: string) => chat.run({ kind: "message", eventId: randomUUID(), at: Date.now(),
    account: "owner", thread: "", text }, randomUUID());
  const contexts = new ManagedContexts(db, store, redact);
  const { faux, streamSimple } = createFaux();
  const onError = vi.fn();
  const runtime = new ManagedRuntime({
    contexts, clock, store, feed: bus, sink: bus, enabled: () => true, onError,
    isBotAudienceCurrent: (id, audience) => chat.isAudienceCurrent(id, audience),
    resolveModel: async () => ({ model: faux.getModel() }), streamSimple,
  });
  try {
    runtime.start();
    const title = "开发 QQ 机器人";
    const scope = { kind: "project", projectId: project.id };
    const result = await bus.submit({ actor: "user", commandId: randomUUID(), issuedAt: clock.now(),
      body: CommandBody.parse({ type: "goal.create", payload: { title, items: [{
        dotId: dot.id, title, scope, description: "实现群消息回复功能", criteria: ["离线回放通过"],
      }] } }) });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    const [order] = store.find("workOrders", {});
    expect(order?.managed?.scope).toEqual(scope);
    const address = { workOrderId: order!.id, revision: order!.managed!.revision };

    // 假模型主动尝试调用未授权的发言工具。核对实际拒绝结果，防止轮次未运行也通过。
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("qq_send", { text: "内部开发样本" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("本人私聊回复"),
    ]);
    const local = await bus.submit({ actor: "user", commandId: randomUUID(), issuedAt: clock.now(),
      body: { type: "dot.message.send", payload: { dotId: dot.id, managed: address, text: "检查回复实现" } } });
    expect(local.status).toBe("accepted");
    await runtime.drain();
    expect(contexts.read(dot.id, address).messages.at(-1)?.text).toContain("无法执行");
    expect(store.find("deliveries", {}).filter(d => d.managed?.audience)).toEqual([]);
    expect(cards).toEqual([]);

    // 本人仍可通过 QQ 明确提问。同一单的本地开发轮次不能成为私聊回复，也不能复用此受众。
    await owner("/ask " + order!.id + " 进度如何");
    const confirm = cards.at(-1)?.buttons.find(b => b.label === "确认提问");
    expect(confirm).toBeDefined();
    await owner("/do " + confirm!.ref);
    await runtime.drain();
    const question = store.find("deliveries", { kind: "user_message" }).find(d => d.managed?.audience)!;
    expect(question).toBeDefined();
    expect(chat.replyProgress(order!.id, "", question.id)?.card.lines).toContain("本人私聊回复");
    const count = cards.length;
    const before = store.find("deliveries", {});
    for (const actor of ["dot", "user"] as const) {
      const attempt = await bus.submit({ actor, commandId: randomUUID(), issuedAt: clock.now(),
        body: { type: "dot.message.send", payload: { dotId: dot.id, text: "内部开发样本",
          managed: { ...address, audience: question.managed!.audience } } } });
      expect(attempt).toMatchObject({ status: "rejected", code: "forbidden" });
    }
    await runtime.drain();
    expect(store.find("deliveries", {})).toEqual(before);
    expect(cards).toHaveLength(count);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await runtime.stop();
    db.close();
  }
});
