// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, it } from "vitest";
import { managedBinding } from "@opendots/core";
import { openDatabase, type Db } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { ManagedContexts } from "./store.ts";

let db: Db | undefined;
afterEach(() => { db?.close(); db = undefined; });
function setup() {
  db = openDatabase(":memory:");
  const store = new SqliteStore(db), projector = new Projector(db);
  const dot = fx.dot({ projectIds: ["p"] });
  const order = fx.workOrder({ managed: { goalId: "g", goalTitle: "目标", revision: 1,
    scope: { kind: "project", projectId: "p", workspaceId: "ws" }, dependsOn: [], paused: false, history: [],
    criteria: [{ id: "c", title: "原验收", status: "pending" }] } });
  projector.upsert("dots", dot);
  projector.upsert("projects", fx.project({ id: "p" }));
  projector.upsert("workspaces", fx.workspace({ id: "ws", projectId: "p", status: "ready" }));
  projector.upsert("workOrders", order);
  const address = { workOrderId: order.id, revision: 1 };
  const b = managedBinding(store, dot, address)!;
  const proposal = { reason: "对应原验收", steps: [{ title: "复现", kind: "execute", dependsOn: [], criteria: [1], expectedEvidence: "本版本记录" }] };
  const text = JSON.stringify({ kind: "opendots.step-plan.v1", ...b, proposal });
  const request = fx.delivery({ id: "request", dotId: dot.id, sessionId: b.sessionId, managed: b,
    status: "delivered", kind: "user_message", source: "user", userInputSource: "user" });
  const reply = fx.delivery({ id: "reply", dotId: dot.id, sessionId: b.sessionId, managed: b,
    status: "delivered", kind: "platform_notice", source: "platform", text, attrs: { reply_to: request.id } });
  const turn = fx.dotTurn({ id: "managed:" + request.id, dotId: dot.id, sessionId: b.sessionId,
    endedAt: "2026-11-15T00:01:00Z", toolCalls: 1, modelRequests: 1 });
  projector.upsert("deliveries", request); projector.upsert("deliveries", reply); projector.upsert("dotTurns", turn);
  const contexts = new ManagedContexts(db, store, text => text);
  const read = () => contexts.read(dot.id, address).stepDrafts;
  return { store, projector, dot, order, request, reply, turn, b, address, contexts, read };
}

it("只有确切工具来源标记加成功结束轮次才暴露可采用草案；普通同文 JSON、其他工具及重启均不采用", () => {
  const { contexts, request, reply, read, projector, turn, dot, address, store } = setup();
  expect(read()).toEqual([]);
  contexts.markStepDraft(request, reply.text);
  expect(read()).toHaveLength(1);
  expect(read()![0]!.draft.proposal.steps[0]!.title).toBe("复现");
  for (const patch of [{ toolCalls: 0 }, { endedAt: null }, { modelRequests: 0 }, { errorKind: "aborted" }, { sessionId: "old" }]) {
    projector.upsert("dotTurns", { ...turn, ...patch });
    expect(read()).toEqual([]);
  }
  projector.upsert("dotTurns", turn);
  expect(new ManagedContexts(db!, store, text => text).read(dot.id, address).stepDrafts).toEqual([]);
  expect(contexts.read(dot.id, address, "", request.id).stepDrafts).toBeUndefined();
});

it("改派、跨单、旧修订和授权代次不能复用建议；修改正文或清除后不能复活原标记", () => {
  const { contexts, request, reply, read, projector, order, dot, store } = setup();
  contexts.markStepDraft(request, reply.text);
  expect(read()).toHaveLength(1);
  projector.upsert("deliveries", { ...reply, text: reply.text.replace("复现", "替换") });
  expect(read()).toEqual([]);
  projector.upsert("deliveries", reply);
  projector.upsert("workOrders", { ...order, managed: { ...order.managed!, revision: 2 } });
  expect(() => read()).toThrow();
  expect(contexts.read(dot.id, { workOrderId: order.id, revision: 2 }).stepDrafts).toEqual([]);
  projector.upsert("workOrders", order);
  projector.upsert("dots", { ...dot, contextGeneration: 2 });
  expect(read()).toEqual([]);
  projector.upsert("dots", dot);
  const foreign = { ...order, id: "other" };
  projector.upsert("workOrders", foreign);
  expect(contexts.read(dot.id, { workOrderId: foreign.id, revision: 1 }).stepDrafts).toEqual([]);
  expect(store.get("workOrders", order.id)?.managed?.revision).toBe(1);
});

it("不接受远程受众、其他请求或不覆盖原验收的草案来源标记", () => {
  const { contexts, request, reply, read, projector, order } = setup();
  contexts.markStepDraft({ ...request, managed: { ...request.managed!, audience: "bot:" + "a".repeat(64) } }, reply.text);
  expect(read()).toEqual([]);
  contexts.markStepDraft({ ...request, userInputSource: "client" }, reply.text);
  expect(read()).toEqual([]);
  contexts.markStepDraft(request, reply.text);
  projector.upsert("workOrders", { ...order, managed: { ...order.managed!, criteria: [
    ...order.managed!.criteria, { id: "new", title: "必须保留", status: "pending" },
  ] } });
  expect(read()).toEqual([]);
});
