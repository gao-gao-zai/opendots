// SPDX-License-Identifier: GPL-3.0-or-later
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ManagedMemoryAction } from "@opendots/contracts";
import { buildBoard, decide, legacyView } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { Gate, createFaux, gated } from "../dot/testing/faux.ts";
import { purgeLeak } from "../secrets/purge.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { ManagedRuntime } from "./runtime.ts";
import { ManagedContexts } from "./store.ts";

let db: Db;
afterEach(() => db.close());

const a = { workOrderId: "wo_A", revision: 1 };
const b = { workOrderId: "wo_B", revision: 1 };
const dotId = "dot_1";
const needle = "only-A-which-must-not-appear-in-B";
const save = { kind: "save", layer: "resource", title: needle, body: "构建步骤" } as const;

function setup() {
  db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const dot = fx.dot({ projectIds: ["A", "B"] });
  projector.upsert("dots", dot);
  projector.upsert("dotSessions", fx.dotSession({ systemPrompt: "legacy-secret" }));
  for (const id of ["A", "B"]) {
    projector.upsert("projects", fx.project({ id, name: "同名", rootPath: "/repo/" + id }));
    projector.upsert("workOrders", fx.workOrder({
      id: "wo_" + id, status: "working", title: "private-" + id, managed: {
        goalId: "g", goalTitle: "g", revision: 1, scope: { kind: "project", projectId: id },
        criteria: [], dependsOn: [], paused: false, history: [],
      },
    }));
  }
  let time = Date.parse("2026-11-15T00:00:00Z");
  let n = 0;
  const clock = { now: () => new Date(++time).toISOString(), nowMs: () => time };
  const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + ++n } });
  const contexts = new ManagedContexts(db, store, text => text);
  const { faux, streamSimple } = createFaux();
  const inputs: string[] = [];
  const errors: number[] = [];
  const runtime = new ManagedRuntime({
    contexts, clock, sink: bus, feed: bus, store, resolveModel: async () => ({ model: faux.getModel() }),
    streamSimple: (model, context, opts) => {
      inputs.push(JSON.stringify(context));
      return streamSimple(model, context, opts);
    },
    enabled: () => true,
    onError: () => { errors.push(1); },
  });
  runtime.start();
  const send = (managed: typeof a, text: string, commandId = "user-" + ++n) => bus.submit({
    commandId, actor: "user", issuedAt: clock.now(),
    body: { type: "dot.message.send", payload: { dotId, text, managed } },
  });
  return { store, bus, contexts, runtime, send, faux, inputs, errors, projector, dot, clock };
}

describe("受管会话", () => {
  it("同名项目串行切换 API 轮次，只恢复相同会话，不夹带旧提示、其他单和记忆", async () => {
    const { store, contexts, runtime, send, faux, inputs, errors, dot, clock } = setup();
    const gate = new Gate();
    faux.setResponses([gated(gate, fauxAssistantMessage("answer-A")), fauxAssistantMessage("answer-B"), fauxAssistantMessage("continue-A")]);
    contexts.change(dotId, a, "one", save);
    expect((await send(a, "first-A", "same")).status).toBe("accepted");
    await gate.entered;
    await send(b, "first-B");
    expect((await send(a, "first-A", "same")).duplicate).toBe(true);
    expect(inputs).toHaveLength(1);
    gate.open();
    await runtime.drain();
    await send(a, "again");
    await runtime.drain();
    expect(errors).toEqual([]);
    expect(inputs).toHaveLength(3);
    expect(inputs[0]).toContain(needle);
    expect(inputs[1]).not.toMatch(/only-A|answer-A|first-A|legacy-secret|private-A/);
    expect(inputs[2]).toContain("answer-A");
    expect(inputs[2]).not.toMatch(/answer-B|first-B|private-B|legacy-secret/);
    expect(contexts.read(dotId, b).messages.map(m => m.text)).toEqual(["first-B", "answer-B"]);
    expect(store.find("dotTurns", {})).toHaveLength(3);
    expect(legacyView(store).find("deliveries", {})).toEqual([]);
    expect(legacyView(store).count("workOrders", {})).toBe(0);
    expect(buildBoard(store, dot, clock.now()).full).not.toContain("private-");
    expect(store.get("dots", dotId)?.currentSessionId).toBe(dot.currentSessionId);
    await runtime.stop();
  });

  it("撤权打断进行中的回复，重新授权不恢复旧资料或原生线程", async () => {
    const { contexts, runtime, send, faux, bus, clock, projector, dot } = setup();
    const gate = new Gate();
    faux.setResponses([gated(gate, fauxAssistantMessage("invalidated"))]);
    contexts.change(dotId, a, "one", save);
    await send(a, "secret");
    await gate.entered;
    const update = (projectIds: string[]) => bus.submit({
      actor: "user", commandId: clock.now(), issuedAt: clock.now(),
      body: { type: "dot.update", payload: { dotId, projectIds } },
    });
    expect((await update(["B"])).status).toBe("accepted");
    await runtime.drain();
    expect(gate.aborted).toBe(true);
    expect(() => contexts.read(dotId, a)).toThrow();
    expect((await update(["A", "B"])).status).toBe("accepted");
    expect(contexts.read(dotId, a)).toMatchObject({ memories: [], messages: [], generation: 3 });
    projector.upsert("dots", { ...dot, model: null });
    expect((await send(a, "不给旧驱动")).status).toBe("rejected");
    expect((await send({ ...b, revision: 8 }, "stale")).status).toBe("rejected");
    await runtime.stop();
  });

  it("共享须确认，已知 ID 和搜索不能越权，删除源记录撤销副本，清除覆盖独立存储", async () => {
    const { contexts, store, runtime } = setup();
    const source = contexts.change(dotId, a, "save", save);
    expect(contexts.change(dotId, a, "save", save)).toEqual(source);
    const share = { kind: "share", layer: "role", sourceId: source.id, title: "中文", body: "偏好中文", confirmed: true } as const;
    expect(ManagedMemoryAction.safeParse({ ...share, confirmed: false }).success).toBe(false);
    expect(() => contexts.change(dotId, b, "bad", share)).toThrow();
    expect(() => contexts.change(dotId, b, "save", save)).toThrow();
    expect(() => contexts.change(dotId, b, "bad-delete", { kind: "delete", id: source.id })).toThrow();
    expect(contexts.read(dotId, b, needle).memories).toEqual([]);
    contexts.change(dotId, a, "share", share);
    expect(contexts.read(dotId, b, "中文").memories).toHaveLength(1);
    expect(store.searchMemories(dotId, needle, { limit: 5 }).hits).toEqual([]);
    purgeLeak(db, { reveal: () => null, values: () => [] }, { outputsDir: "missing", reportsDir: "missing" }, { values: [needle], secretNames: [] });
    expect(JSON.stringify(db.all("SELECT * FROM managed_memories"))).not.toContain(needle);
    contexts.change(dotId, a, "delete", { kind: "delete", id: source.id });
    expect(contexts.read(dotId, b).memories).toEqual([]);
    await runtime.stop();
  });
});
