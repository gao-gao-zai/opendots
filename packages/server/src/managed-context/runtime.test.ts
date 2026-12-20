// SPDX-License-Identifier: GPL-3.0-or-later
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ManagedMemoryAction } from "@opendots/contracts";
import { buildBoard, decide, legacyView, readBotReply } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { Gate, createFaux, gated } from "../dot/testing/faux.ts";
import { API, tokenHarness } from "../http/m5-d-harness.ts";
import { makeHarness, SseReader } from "../http/test-helpers.ts";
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

function setup(isBotAudienceCurrent = (_dotId: string, _audience: string) => false) {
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
    enabled: () => true, isBotAudienceCurrent,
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
  it("只恢复确定未发的本地请求，轮转任务且不重放已开始或已计费的轮次", async () => {
    const { runtime, send, contexts, inputs, faux, store } = setup();
    await runtime.stop();
    await send(a, "a-one");
    await send(a, "a-two");
    await send(b, "b-one");
    const pending = contexts.pending();
    expect(pending).toHaveLength(3);
    expect(contexts.read(dotId, b).messages[0]?.requestState).toBe("queued");
    faux.setResponses(["first", "second", "third"].map(text => fauxAssistantMessage(text)));
    runtime.start();
    await runtime.drain();
    expect(inputs).toHaveLength(3);
    expect(inputs[0]).toContain("a-one");
    expect(inputs[1]).toContain("b-one");
    expect(inputs[2]).toContain("a-two");
    expect(contexts.read(dotId, b).messages[0]?.requestState).toBeUndefined();
    expect(contexts.pending()).toEqual([]);
    await runtime.stop();
    db.run("INSERT INTO managed_pending VALUES (?)", pending[0]!.id);
    runtime.start();
    await runtime.drain();
    expect(store.find("dotTurns", {})).toHaveLength(3);
    expect(contexts.pending()).toEqual([]);
    await runtime.stop();
  });

  it("只从当前分区压缩早期消息，清除后重建上下文不复活旧摘录", async () => {
    const { runtime, send, inputs, faux } = setup();
    faux.setResponses(Array.from({ length: 15 }, () => fauxAssistantMessage("ok")));
    await send(b, "private-other-scope");
    await runtime.drain();
    await send(a, needle);
    await runtime.drain();
    for (let i = 0; i < 10; i++) {
      await send(a, "follow-up-" + i);
      await runtime.drain();
    }
    expect(inputs.at(-1)).toContain("summary");
    expect(inputs.at(-1)).toContain(needle);
    expect(inputs.at(-1)).not.toContain("private-other-scope");
    purgeLeak(db, { reveal: () => null, values: () => [] }, { outputsDir: "missing", reportsDir: "missing" }, { values: [needle], secretNames: [] });
    await send(a, "after purge");
    await runtime.drain();
    expect(inputs.at(-1)).toContain("after purge");
    expect(inputs.at(-1)).not.toContain(needle);
    await runtime.stop();
  });

  it("重启不把已经撤权的任务发给模型", async () => {
    const { runtime, send, contexts, inputs, projector, dot } = setup();
    await runtime.stop();
    await send(a, "obsolete");
    projector.upsert("dots", { ...dot, contextGeneration: 2 });
    runtime.start();
    await runtime.drain();
    expect(inputs).toEqual([]);
    expect(contexts.pending()).toEqual([]);
    await runtime.stop();
  });

  it("记忆历史隔离、检索、冲突、恢复、清除与删除同步", async () => {
    const { contexts, runtime } = setup();
    const { id } = contexts.change(dotId, a, "src", save);
    expect(contexts.read(dotId, a, needle).memories).toHaveLength(1);
    const edit = { kind: "edit", id, version: 1, title: "新版本", body: "本地文档" } as const;
    contexts.change(dotId, a, "edit", edit);
    expect(() => contexts.history(dotId, b, id)).toThrow();
    expect(() => contexts.change(dotId, a, "stale", edit)).toThrow();
    expect(contexts.read(dotId, a, needle).memories).toHaveLength(0);
    expect(contexts.read(dotId, a, "新版本").memories[0]?.version).toBe(2);
    expect(contexts.history(dotId, a, id)[0]?.title).toBe(needle);
    contexts.change(dotId, a, "restore", { kind: "restore", id, from: 1, version: 2 });
    expect(contexts.read(dotId, a, needle).memories[0]?.version).toBe(3);
    purgeLeak(db, { reveal: () => null, values: () => [] }, { outputsDir: "missing", reportsDir: "missing" }, { values: [needle], secretNames: [] });
    expect(JSON.stringify(contexts.history(dotId, a, id))).not.toContain(needle);
    expect(contexts.read(dotId, a).memories[0]?.version).toBe(4);
    expect(() => contexts.change(dotId, a, "stale-window", { ...edit, version: 3, body: needle })).toThrow("记忆已更新");
    expect(() => contexts.change(dotId, a, "stale-restore", { kind: "restore", id, from: 1, version: 3 })).toThrow("记忆已更新");
    expect(contexts.read(dotId, a, needle).memories).toEqual([]);
    expect(() => contexts.change(dotId, a, "old-delete", { kind: "delete", id, version: 3 })).toThrow("记忆已更新");
    contexts.change(dotId, a, "delete", { kind: "delete", id, version: 4 });
    expect(db.all("SELECT * FROM managed_memory_history")).toEqual([]);
    expect(db.all("SELECT * FROM managed_memory_fts")).toEqual([]);
    await runtime.stop();
  });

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
    const stale = contexts.read(dotId, a).sessionId;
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
    expect(() => contexts.change(dotId, { ...a, sessionId: stale }, "old-tab", save)).toThrow();
    const oldWindow = { ...a, sessionId: stale };
    expect((await send(oldWindow, "旧窗口")).status).toBe("rejected");
    projector.upsert("dots", { ...dot, model: null });
    expect((await send(a, "不给旧驱动")).status).toBe("rejected");
    expect((await send({ ...b, revision: 8 }, "stale")).status).toBe("rejected");
    await runtime.stop();
  });

  it("共享受众绑定预览和当前资源，只有同项目的另一单能读，删除来源同时撤销副本", async () => {
    const { contexts, store, projector, runtime } = setup();
    const next = { workOrderId: "wo_A_next", revision: 1 };
    const order = store.get("workOrders", a.workOrderId)!;
    projector.upsert("workOrders", { ...order, id: next.workOrderId });
    const source = contexts.change(dotId, a, "task", { ...save, layer: "task" });
    const metadata = { layer: "personal", target: "resource", sourceId: source.id, sourceVersion: 1 } as const;
    const draft = { ...metadata, content: { title: "共享副本", body: "仅当前资源内使用" } };
    const action = { kind: "share", ...metadata, ...contexts.preview(dotId, a, draft), confirmed: true } as const;
    expect(() => contexts.change(dotId, a, "widen", { ...action, target: "dot" })).toThrow("受众");
    expect(contexts.read(dotId, next).memories).toEqual([]);
    const copy = contexts.change(dotId, a, "confirm", action);
    expect(contexts.read(dotId, next, "共享副本").memories).toMatchObject([{ id: copy.id, shareTarget: "resource" }]);
    expect(contexts.ownerPage(dotId, "共享副本", 0).items).toMatchObject([{ id: copy.id, shareTarget: "resource" }]);
    expect(contexts.read(dotId, b, "共享副本").memories).toEqual([]);
    expect(contexts.read(dotId, b, "资源").memories).toEqual([]);
    expect(() => contexts.history(dotId, b, copy.id)).toThrow();
    expect(() => contexts.change(dotId, b, "other", { kind: "delete", id: copy.id, version: 1 })).toThrow();
    contexts.ownerDelete(source.id, 1, "clear-source");
    expect(contexts.read(dotId, next).memories).toEqual([]);
    expect(contexts.ownerPage(dotId, "", 0).items).toEqual([]);
    expect(db.all("SELECT * FROM managed_memory_fts")).toEqual([]);
    expect(db.all("SELECT * FROM managed_memory_origin")).toEqual([]);
    await runtime.stop();
  });

  it("资料单无跨单资源受众，服务端拒绝伪造的范围", async () => {
    const { contexts, store, projector, runtime } = setup();
    const order = store.get("workOrders", a.workOrderId)!;
    projector.upsert("workOrders", { ...order, managed: { ...order.managed!, scope: { kind: "materials" } } });
    const source = contexts.change(dotId, a, "task", { ...save, layer: "task" });
    const draft = { layer: "role", target: "resource", sourceId: source.id, sourceVersion: 1 } as const;
    expect(() => contexts.preview(dotId, a, draft)).toThrow("资料任务");
    expect(contexts.preview(dotId, a, { ...draft, target: "dot" })).toHaveProperty("preview");
    expect(contexts.read(dotId, b).memories).toEqual([]);
    await runtime.stop();
  });

  it("共享须确认，已知 ID 和搜索不能越权，删除源记录撤销副本，清除覆盖独立存储", async () => {
    const { contexts, store, runtime } = setup();
    const source = contexts.change(dotId, a, "save", save);
    expect(contexts.change(dotId, a, "save", save)).toEqual(source);
    const draft = { layer: "role", target: "dot", sourceId: source.id, sourceVersion: 1 } as const;
    const share = { kind: "share", ...draft, ...contexts.preview(dotId, a, { ...draft, content: { title: "中文", body: "偏好中文" } }), confirmed: true } as const;
    expect(contexts.ownerPage(undefined, "", 0).items).toHaveLength(1);
    expect(() => contexts.change(dotId, a, "other-layer", { ...share, layer: "personal" })).toThrow("受众");
    expect(() => contexts.change(dotId, a, "other-body", { ...share, body: "新内容" })).toThrow("重新预览");
    expect(ManagedMemoryAction.safeParse({ ...share, confirmed: false }).success).toBe(false);
    expect(() => contexts.change(dotId, b, "bad", share)).toThrow();
    expect(() => contexts.change(dotId, b, "save", save)).toThrow();
    expect(() => contexts.change(dotId, b, "bad-delete", { kind: "delete", id: source.id, version: 1 })).toThrow();
    expect(contexts.read(dotId, b, needle).memories).toEqual([]);
    const { id } = contexts.change(dotId, a, "share", share);
    expect(contexts.read(dotId, b, "中文").memories).toMatchObject([{ id, editable: false }]);
    // Simulate a pre-upgrade copy with a restorable version. Even its original author
    // must revoke and create a freshly reviewed copy rather than updating it in place.
    db.run("INSERT INTO managed_memory_history VALUES (?,?,?,?)", id, 1, "历史", "旧副本");
    db.run("UPDATE managed_memories SET version=2 WHERE id=?", id);
    for (const addr of [a, b]) {
      expect(() => contexts.change(dotId, addr, "edit-copy", { kind: "edit", id, version: 2, title: "改写", body: needle })).toThrow("撤销共享");
      expect(() => contexts.change(dotId, addr, "restore-copy", { kind: "restore", id, version: 2, from: 1 })).toThrow("撤销共享");
    }
    expect(() => contexts.change(dotId, b, "old-copy", { kind: "delete", id, version: 1 })).toThrow("记忆已更新");
    expect(contexts.read(dotId, b).memories).toMatchObject([{ id, body: "偏好中文", version: 2 }]);
    expect(store.searchMemories(dotId, needle, { limit: 5 }).hits).toEqual([]);
    purgeLeak(db, { reveal: () => null, values: () => [] }, { outputsDir: "missing", reportsDir: "missing" }, { values: [needle], secretNames: [] });
    expect(JSON.stringify(db.all("SELECT * FROM managed_memories"))).not.toContain(needle);
    expect(contexts.read(dotId, b, "中文").memories).toEqual([]);
    expect(() => contexts.change(dotId, a, "old-share", { ...share, body: needle })).toThrow("来源记忆已变化");
    expect(contexts.read(dotId, b, needle).memories).toEqual([]);
    contexts.change(dotId, a, "delete", { kind: "delete", id: source.id, version: 2 });
    expect(contexts.read(dotId, b).memories).toEqual([]);
    await runtime.stop();
  });
});

it("本人核对脱敏候选，旧版本、撤权和归档记忆只能查阅及按版本删除", async () => {
  const { contexts, store, runtime, projector, dot, bus } = setup();
  const h = await makeHarness({ managedContexts: contexts, store, sink: bus });
  const archive = API + "/managed-memories";
  const { id } = contexts.change(dotId, a, "save", { ...save, title: "同名", body: "private-A /repo/A/file a@example.com" });
  const address = { ...a, sessionId: contexts.read(dotId, a).sessionId };
  const draft = { layer: "role", target: "dot", sourceId: id, sourceVersion: 1 } as const;
  const preview = await h.request("POST", API + "/dots/" + dotId + "/managed-context/preview", { body: { address, draft } });
  expect(preview.status).toBe(200);
  const candidate = await preview.json() as { title: string; body: string; preview: string };
  expect(candidate.title + candidate.body).not.toMatch(/同名|private-A|repo|example/);
  expect(contexts.read(dotId, b).memories).toEqual([]);
  const copy = contexts.change(dotId, address, "share", { ...draft, ...candidate, kind: "share", confirmed: true });
  expect(contexts.ownerPage(dotId, "", 0).items[0]).toMatchObject({ id: copy.id, state: "current", sourceVersion: 1 });
  contexts.ownerDelete(copy.id, 1, "revoke");
  expect(() => contexts.change(dotId, address, "replay", { ...draft, ...candidate, kind: "share", confirmed: true })).toThrow("重新预览");
  expect(contexts.read(dotId, b).memories).toEqual([]);
  contexts.change(dotId, address, "edit", { kind: "edit", id, version: 1, title: "now", body: "current" });
  const order = store.get("workOrders", a.workOrderId)!;
  projector.upsert("workOrders", { ...order, managed: { ...order.managed!, revision: 2 } });
  expect(contexts.ownerPage(dotId, "current", 0).items[0]).toMatchObject({ state: "history", sessionId: null, revision: 1 });
  expect(() => contexts.change(dotId, { ...a, revision: 2 }, "stale", { kind: "restore", id, version: 2, from: 1 })).toThrow();
  projector.upsert("dots", { ...dot, contextGeneration: 2 });
  expect(contexts.read(dotId, { ...a, revision: 2 }).memories).toEqual([]);
  projector.upsert("dots", { ...dot, archivedAt: dot.createdAt });
  const listing = await h.request("GET", archive);
  expect(listing.headers.get("cache-control")).toContain("no-store");
  expect(await listing.json()).toMatchObject({ items: [{ id, state: "archived", version: 2, sessionId: null }] });
  expect(await (await h.request("GET", archive + "/" + id + "/history")).json()).toMatchObject([{ version: 1 }]);
  const remove = (version?: number) => h.request("POST", archive + "/" + id + "/delete", { body: { version, commandId: "rm" } });
  expect((await remove()).status).toBe(400);
  expect((await remove(0)).status).toBe(400);
  expect((await remove(1)).status).toBe(409);
  expect((await remove(2)).status).toBe(200);
  expect((await remove(2)).status).toBe(200);
  for (const table of ["managed_memories", "managed_memory_origin", "managed_memory_history", "managed_memory_fts"])
    expect(db.all("SELECT * FROM " + table)).toEqual([]);
  await runtime.stop();
});

it("owner HTTP reads and sends only within the selected order and revision", async () => {
  const { contexts, runtime, store, bus, faux } = setup();
  const h = await makeHarness({ managedContexts: contexts, store, sink: bus });
  const path = API + "/dots/" + dotId + "/managed-context";
  const get = (id: string) => h.request("GET", path + "?workOrderId=" + id + "&revision=1");
  const forged = { ...a, audience: "bot:" + "1".repeat(64) };
  expect((await h.request("POST", path, { body: { ...forged, action: save, commandId: "fake" } })).status).toBe(400);
  for (const commandId of ["fake", "cmd:bot:fake"]) {
    expect((await h.request("POST", API + "/dots/" + dotId + "/messages", {
      body: { managed: forged, text: needle, commandId },
    })).status).toBe(400);
  }
  expect(store.find("deliveries", {})).toEqual([]);
  expect((await h.request("POST", path, { body: { ...a, action: save, commandId: "x" } })).status).toBe(200);
  const saved = contexts.read(dotId, a).memories[0]!;
  for (const version of [undefined, 0, -1, 1.5]) {
    const action = { kind: "delete", id: saved.id, version };
    expect((await h.request("POST", path, { body: { ...a, action, commandId: "delete-invalid" } })).status).toBe(400);
  }
  expect(contexts.read(dotId, a).memories).toHaveLength(1);
  faux.setResponses([fauxAssistantMessage("answer-A")]);
  expect((await h.request("POST", API + "/dots/" + dotId + "/messages", {
    body: { managed: a, text: needle, commandId: "y" },
  })).status).toBe(200);
  await runtime.drain();
  const first = await get(a.workOrderId);
  expect(first.headers.get("cache-control")).toContain("no-store");
  expect(await first.text()).toContain("answer-A");
  expect(await (await get(b.workOrderId)).text()).not.toContain(needle);
  expect((await get("missing")).status).toBe(404);
  expect(await (await h.request("GET", API + "/dots/" + dotId + "/deliveries")).text()).not.toContain(needle);
  expect(await (await h.request("GET", API + "/work-orders")).text()).not.toContain("private-A");
  expect(await (await h.request("GET", API + "/work-orders?managed=1")).text()).toContain("private-A");
  await runtime.stop();
});

it("an admin API token cannot recover managed data via known IDs, list, hierarchy or MCP", async () => {
  const { store, contexts, runtime } = setup();
  const h = await tokenHarness({ managedContexts: contexts });
  h.store.append({ type: "dot.created", payload: fx.dot() });
  h.store.append({ type: "work_order.updated", payload: store.get("workOrders", a.workOrderId)! });
  h.store.append({ type: "agent.updated", payload: fx.agent({ title: needle, workOrderId: a.workOrderId }) });
  const { token } = await h.activeToken("admin");
  for (const path of ["/work-orders?managed=1", "/agents", "/dots/hierarchy"]) {
    const response = await h.bearer("GET", API + path, token);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toMatch(/only-A|private-A/);
  }
  for (const path of ["/managed-memories", "/managed-memories/guessed/history", "/work-orders/wo_A?managed=1", "/agents/ag_1", "/agents/ag_1/model-usage", "/dots/dot_1/managed-context?workOrderId=wo_A&revision=1"]) {
    const response = await h.bearer("GET", API + path, token);
    expect([403, 404]).toContain(response.status);
    expect(await response.text()).not.toMatch(/only-A|private-A/);
  }
  const response = await h.mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "opendots_work_orders", arguments: { action: "list" } } });
  expect(await response.text()).toContain("没有任务单");
  const cursor = h.store.lastSequence();
  const agent = fx.agent({ title: needle, workOrderId: a.workOrderId });
  h.store.append({ type: "agent.updated", payload: agent });
  const stream = await h.bearer("GET", API + "/events?after=" + cursor, token);
  const reader = new SseReader(stream.body!);
  try {
    expect((await reader.frames(1))[0]?.event).toBe("synchronized");
    h.feed.publish(h.store.append({ type: "agent.updated", payload: agent }));
    h.feed.publish(h.store.append({ type: "dot.created", payload: fx.dot({ id: "sentinel" }) }));
    expect((await reader.frames(1))[0]?.data).toContain("sentinel");
  } finally {
    await reader.cancel();
  }
  await runtime.stop();
});

it("private bot sessions require trusted issuance and never inherit web content or another epoch", async () => {
  const previous = { ...a, audience: "bot:" + "1".repeat(64) };
  const next = { ...a, audience: "bot:" + "2".repeat(64) };
  let current = previous.audience;
  const { contexts, runtime, send, faux, inputs, store } = setup((id, audience) => id === dotId && current === audience);
  contexts.change(dotId, a, "memory", save);
  expect((await send(previous, "forged", "web")).status).toBe("rejected");
  expect((await send(a, "missing audience", "cmd:bot:fake")).status).toBe("rejected");
  faux.setResponses([fauxAssistantMessage("local-answer"), fauxAssistantMessage("private-answer"), fauxAssistantMessage("new-answer")]);
  await send(a, "local-message");
  await runtime.drain();
  const first = await send(previous, "private-question", "cmd:bot:one");
  await runtime.drain();
  expect(first.status).toBe("accepted");
  expect(inputs[1]).toContain("private-question");
  expect(inputs[1]).not.toMatch(/only-A|private-A|local-message|local-answer/);
  expect(readBotReply(store, dotId, previous)).toMatchObject({ reply: "private-answer" });
  expect(JSON.stringify(contexts.read(dotId, a))).not.toContain("private-answer");
  expect(() => contexts.change(dotId, previous, "unauthorized", save)).toThrow();
  current = next.audience;
  expect(readBotReply(store, dotId, next)).toBeNull();
  await send(previous, "old audience", "cmd:bot:stale");
  await runtime.drain();
  expect(inputs).toHaveLength(2);
  await send(next, "new-question", "cmd:bot:two");
  await runtime.drain();
  expect(inputs[2]).not.toMatch(/private-question|private-answer|local-message|only-A/);
  expect(readBotReply(store, dotId, next)).toMatchObject({ reply: "new-answer" });
  await runtime.stop();
});

it("drops an in-flight private answer after unlinking and never releases it to the web", async () => {
  const privateAddress = { ...a, audience: "bot:" + "3".repeat(64) };
  let linked = true;
  const { store, runtime, send, faux, contexts } = setup(() => linked);
  const gate = new Gate();
  faux.setResponses([gated(gate, fauxAssistantMessage("removed-private-answer"))]);
  expect((await send(privateAddress, "pending question", "cmd:bot:pending")).status).toBe("accepted");
  await gate.entered;
  linked = false;
  gate.open();
  await runtime.drain();
  expect(readBotReply(store, dotId, privateAddress)).toMatchObject({ reply: null });
  expect(contexts.read(dotId, a).messages).toEqual([]);
  expect(JSON.stringify(store.find("deliveries", {}))).not.toContain("removed-private-answer");
  expect(store.find("dotTurns", {})).toMatchObject([{ modelRequests: 1, errorKind: "aborted" }]);
  expect(store.get("dots", dotId)?.status).toBe("idle");
  await runtime.stop();
});

it("reopens projected handoff references without importing private source messages, then drops in-flight replies on revocation", async () => {
  const { store, projector, contexts, bus, runtime, send, clock, faux, inputs } = setup();
  const members = [a.workOrderId, b.workOrderId];
  for (const key of members) {
    const order = store.get("workOrders", key)!;
    projector.upsert("workOrders", { ...order, managed: { ...order.managed!, members,
      dependsOn: key === b.workOrderId ? [a.workOrderId] : [],
      criteria: [{ id: "r1-c1", title: "核实", status: "pending" }] } });
  }
  const source = { ...a, criterionId: "r1-c1" };
  const command = (id: string) => ({ commandId: "handoff-" + id, actor: "user" as const, issuedAt: clock.now() });
  const reviewed = await bus.submit({ ...command("review"), body: { type: "work_order.review",
    payload: { ...source, status: "passed", evidence: needle } } });
  expect(reviewed, JSON.stringify(reviewed)).toMatchObject({ status: "accepted" });
  const shared = await bus.submit({ ...command("share"), body: { type: "work_order.control",
    payload: { ...b, action: "share", source, confirmed: true, generation: 1, dotId, summary: "approved-digest" } } });
  expect(shared, JSON.stringify(shared)).toMatchObject({ status: "accepted" });
  const address = { ...b, revision: 2 };
  const reopened = new ManagedContexts(db, new SqliteStore(db), text => text);
  expect(reopened.read(dotId, address).sessionId).toBe(contexts.read(dotId, address).sessionId);
  expect(() => reopened.read(dotId, b)).toThrow();
  const gate = new Gate();
  faux.setResponses([gated(gate, fauxAssistantMessage("must-not-leak"))]);
  expect((await send(address, "整理")).status).toBe("accepted");
  await gate.entered;
  expect(inputs[0]).toContain("approved-digest");
  expect(inputs[0]).not.toMatch(/only-A|private-A/);
  const revoked = await bus.submit({ ...command("revoke"), body: { type: "work_order.control",
    payload: { ...address, action: "revoke", source } } });
  expect(revoked, JSON.stringify(revoked)).toMatchObject({ status: "accepted" });
  await runtime.drain();
  expect(gate.aborted).toBe(true);
  expect(() => reopened.read(dotId, address)).toThrow();
  expect(reopened.read(dotId, { ...b, revision: 3 }).messages).toEqual([]);
  expect(JSON.stringify(store.find("deliveries", {}))).not.toContain("must-not-leak");
  await runtime.stop();
});

it("unregistering a workspace aborts its in-flight conversation and rejects stale windows", async () => {
  const { store, projector, bus, runtime, contexts, send, clock, faux } = setup();
  const ws = fx.workspace({ kind: "existing_dir", projectId: "A" });
  projector.upsert("workspaces", ws);
  const order = store.get("workOrders", a.workOrderId)!;
  projector.upsert("workOrders", { ...order, managed: { ...order.managed!,
    scope: { kind: "project", projectId: "A", workspaceId: ws.id } } });
  const stale = { ...a, sessionId: contexts.read(dotId, a).sessionId };
  const gate = new Gate();
  faux.setResponses([gated(gate, fauxAssistantMessage("removed-workspace-reply"))]);
  expect((await send(stale, "正在检查")).status).toBe("accepted");
  await gate.entered;
  const removed = await bus.submit({ commandId: "unregister", actor: "user", issuedAt: clock.now(),
    body: { type: "workspace.remove", payload: { workspaceId: ws.id } } });
  expect(removed, JSON.stringify(removed)).toMatchObject({ status: "accepted" });
  await runtime.drain();
  expect(gate.aborted).toBe(true);
  expect(() => contexts.read(dotId, stale)).toThrow();
  expect((await send(stale, "旧窗口")).status).toBe("rejected");
  expect(JSON.stringify(store.find("deliveries", {}))).not.toContain("removed-workspace-reply");
  await runtime.stop();
});
