// SPDX-License-Identifier: GPL-3.0-or-later
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { managedBinding, decide } from "@opendots/core";
import { afterEach, expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { createFaux } from "../dot/testing/faux.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { ManagedRuntime } from "./runtime.ts";
import { ManagedContexts } from "./store.ts";

let db: Db | undefined;
afterEach(() => { db?.close(); db = undefined; });

it("用户消息经实际受管轮次调用 step_plan 后可读回草案；同文普通回复不可信，修订后原草案失效", async () => {
  db = openDatabase(":memory:");
  const store = new SqliteStore(db), projector = new Projector(db);
  const dot = fx.dot({ projectIds: ["p"] });
  const order = fx.workOrder({ status: "working", description: "先复现再修复，仅限本项目，禁止发布", managed: { goalId: "g", goalTitle: "目标", revision: 1,
    scope: { kind: "project", projectId: "p", workspaceId: "ws" }, criteria: [{ id: "c1", title: "回归", status: "pending" }],
    dependsOn: [], paused: false, history: [] } });
  projector.upsert("dots", dot); projector.upsert("dotSessions", fx.dotSession());
  projector.upsert("projects", fx.project({ id: "p" }));
  projector.upsert("workspaces", fx.workspace({ id: "ws", projectId: "p", status: "ready" }));
  projector.upsert("workOrders", order);
  let n = 0, time = Date.parse("2026-11-15T00:00:00Z");
  const clock = { now: () => new Date(++time).toISOString(), nowMs: () => time };
  const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + ++n } });
  const contexts = new ManagedContexts(db, store, text => text);
  const { faux, streamSimple } = createFaux();
  const runtime = new ManagedRuntime({ contexts, clock, store, sink: bus, feed: bus, streamSimple,
    resolveModel: async () => ({ model: faux.getModel() }), enabled: () => true, onError: () => { throw new Error("unexpected runtime failure"); } });
  const address = { workOrderId: order.id, revision: 1 };
  const binding = managedBinding(store, dot, address)!;
  const proposal = { reason: "按原要求先复现", steps: [{ title: "复现与回归", kind: "execute", dependsOn: [], criteria: [1], expectedEvidence: "同版本失败及回归记录" }] };
  const encoded = JSON.stringify({ kind: "opendots.step-plan.v1", ...binding, proposal });
  const send = () => bus.submit({ commandId: "ask-" + ++n, actor: "user", issuedAt: clock.now(),
    body: { type: "dot.message.send", payload: { dotId: dot.id, managed: address, text: "请建议本单步骤" } } });
  runtime.start();
  try {
    faux.setResponses([fauxAssistantMessage(encoded)]);
    expect((await send()).status).toBe("accepted");
    await runtime.drain();
    expect(contexts.read(dot.id, address).stepDrafts).toEqual([]);
    faux.setResponses([{ ...fauxAssistantMessage(""), stopReason: "toolUse", content: [
      { type: "toolCall", id: "call-plan", name: "step_plan", arguments: proposal },
    ] }]);
    expect((await send()).status).toBe("accepted");
    await runtime.drain();
    const drafts = contexts.read(dot.id, address).stepDrafts!;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.draft.proposal).toEqual(proposal);
    const turn = store.get("dotTurns", "managed:" + drafts[0]!.requestId)!;
    expect(turn.toolCalls).toBe(1); expect(turn.modelRequests).toBe(1); expect(turn.endedAt).toBeTruthy();
    const revised = await bus.submit({ commandId: "revise", actor: "user", issuedAt: clock.now(), body: { type: "work_order.control", payload: {
      workOrderId: order.id, revision: 1, action: "revise", description: order.description, criteria: ["回归"],
      steps: [{ title: "复现与回归", kind: "execute", dependsOn: [] }],
    } } });
    expect(revised.status).toBe("accepted");
    expect(contexts.read(dot.id, { workOrderId: order.id, revision: 2 }).stepDrafts).toEqual([]);
    expect(() => contexts.read(dot.id, address)).toThrow();
  } finally { await runtime.stop(); }
});
