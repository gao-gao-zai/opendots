// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ManagedAddress, ManagedContextView, ManagedMemoryAction } from "@opendots/contracts";
import { buildBoard, legacyView } from "@opendots/core";
import { expect, test, vi } from "vitest";
import { StepGate } from "../src/compaction-f2b.ts";
import { Scenario, FauxDotModel, dotSubmit, fauxAssistantMessage, fauxToolCall, gitObjectsContain, memoryRepoDir } from "../src/index.ts";
import { rootWs } from "./m4-rules-helpers.ts";
import { activeToken, bearer, browser, Sse, tool, type Browser } from "./m5-d-token-helpers.ts";

const marker = "scopeA723private";
const contextPath = (sc: Scenario) => "/dots/" + sc.dotId + "/managed-context";
const query = (sc: Scenario, address: ManagedAddress) => contextPath(sc) + "?workOrderId=" + address.workOrderId +
  "&revision=" + address.revision + (address.sessionId ? "&sessionId=" + encodeURIComponent(address.sessionId) : "");

async function read(sc: Scenario, web: Browser, address: ManagedAddress, q = "") {
  const res = await web.call("GET", query(sc, address) + "&q=" + encodeURIComponent(q));
  expect(res.status, res.text).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  return res.json as ManagedContextView;
}

async function memory(sc: Scenario, web: Browser, address: ManagedAddress, action: ManagedMemoryAction) {
  const res = await web.command("POST", contextPath(sc), { ...address, action });
  expect(res.status, res.text).toBe(200);
  return res.json.result.id as string;
}

async function orders(sc: Scenario, web: Browser) {
  const common = { dotId: sc.dotId, description: "核对本项", criteria: ["核对来源"] };
  const result = await web.command("POST", "/goals", { title: "核对", items: [
    { ...common, title: "A " + marker, scope: { kind: "project", projectId: sc.projectId, workspaceId: rootWs(sc) } },
    { ...common, title: "B-only", scope: { kind: "materials" } },
  ] });
  expect(result.status, result.text).toBe(200);
  const [a, b] = result.json.result.workOrderIds as [string, string];
  const bind = async (workOrderId: string) => {
    const address = { workOrderId, revision: 1 };
    return { ...address, sessionId: (await read(sc, web, address)).sessionId };
  };
  return { a: await bind(a), b: await bind(b) };
}

async function dispatch(sc: Scenario, a: ManagedAddress) {
  await sc.run("user", { type: "work_order.dispatch", payload: {
    workOrderId: a.workOrderId, revision: a.revision, runtimeId: "rt:codex", preset: "read_only",
  } });
  await sc.settle();
  const agentId = sc.get("workOrders", a.workOrderId).managed!.agentId!;
  const session = sc.codex.sessions.find(s => s.input.agentId === agentId)!;
  expect(session.activeTurnId).toBeTruthy();
  return session;
}

async function send(sc: Scenario, managed: ManagedAddress, text: string) {
  return await sc.run("user", { type: "dot.message.send", payload: { dotId: sc.dotId, managed, text } }) as { deliveryId: string };
}

async function reply(sc: Scenario, managed: ManagedAddress, text: string) {
  const { deliveryId } = await send(sc, managed, text);
  const result = () => sc.deliveries({ sessionId: managed.sessionId }).find(d => d.attrs.reply_to === deliveryId);
  await sc.waitFor("受管回复", () => !!result());
  return result()!;
}

test("T16 B 摘录生成后收到 A 的迟到报告和定时唤醒，在途重启后仍只恢复本单", async () => {
  const gate = new StepGate();
  const model = new FauxDotModel();
  const stream = model.streamSimple;
  let interrupted = false;
  // Shutdown aborts the model request. The fake provider otherwise cannot observe
  // cancellation while its scripted response is waiting.
  const spy = vi.spyOn(model, "streamSimple").mockImplementation((m, context, options) => {
    if (JSON.stringify(context).includes("B-interrupt")) {
      options?.signal?.addEventListener("abort", () => { interrupted = true; gate.open(); }, { once: true });
    }
    return stream(m, context, options);
  });
  let sc = await Scenario.create({ http: true, model });
  try {
    let web = await browser(sc);
    const { a, b } = await orders(sc, web);
    expect(a.sessionId).not.toBe(b.sessionId);
    await memory(sc, web, a, { kind: "save", layer: "resource", title: marker, body: "仅供 A" });
    const session = await dispatch(sc, a);
    await sc.run("user", { type: "schedule.create", payload: {
      dotId: sc.dotId, title: "定时查看", instruction: "legacy-wake", schedule: { kind: "daily", times: ["09:01"] }, timezone: "UTC",
    } });
    for (let i = 0; i < 9; i++) await reply(sc, b, "B-question-" + i);
    model.script(gate.step(fauxAssistantMessage("never-publish")));
    const { deliveryId } = await send(sc, b, "B-interrupt");
    await gate.entered;
    const pending = model.payloads.at(-1)!;
    expect(pending.options).toMatchObject({ sessionId: b.sessionId, cacheRetention: "none" });
    expect(JSON.stringify(pending.context)).toMatch(/summary.*B-question-0/);
    // Each watchdog tick schedules the next one only once its bus work completes.
    // Leave the managed turn blocked while advancing through the first tick.
    const interval = sc.app.store.settings().watchdog.intervalSec * 1000;
    const arm = sc.clock!.setTimeout;
    let mark!: () => void;
    const rearmed = new Promise<void>(resolve => { mark = resolve; });
    const timers = vi.spyOn(sc.clock!, "setTimeout").mockImplementation((fn, delay) => {
      const result = arm(fn, delay);
      if (delay === interval) mark();
      return result;
    });
    try {
      sc.clock!.advanceTo("2026-11-15T09:00:31Z");
      // The paged scan can yield while the command bus is already idle.
      // Wait for the actual re-arm instead of guessing the number of event-loop turns.
      await rearmed;
    } finally { timers.mockRestore(); }
    sc.clock!.advanceTo("2026-11-15T09:01:05Z");
    await session.submitReport({ summary: "late-" + marker });
    session.endTurn();
    await sc.waitFor("定时投递与报告均已落库", () => sc.deliveries({ kind: "scheduled_task" }).length === 1 &&
      sc.deliveries({ kind: "agent_report" }).length === 1);
    expect(sc.get("dotTurns", "managed:" + deliveryId).endedAt).toBeNull();
    expect(sc.one("deliveries", { kind: "agent_report" })).toMatchObject({ sessionId: a.sessionId, status: "delivered" });
    expect(sc.one("deliveries", { kind: "scheduled_task" }).managed).toBeUndefined();
    sc = await sc.restart({ app: { port: 0 } });
    web = await browser(sc);
    expect(interrupted).toBe(true);
    expect((await read(sc, web, a)).messages.some(m => m.kind === "report" && m.text.includes("late-" + marker))).toBe(true);
    expect(sc.one("deliveries", { kind: "scheduled_task" }).status).toBe("delivered");
    model.script(fauxAssistantMessage([fauxToolCall("goal_current", {})], { stopReason: "toolUse" }));
    expect((await reply(sc, b, "核对本单")).text).toContain("B-only");
    const view = await read(sc, web, b);
    expect(view.messages.filter(m => m.text === "B-interrupt")).toMatchObject([{ requestState: "unknown" }]);
    const allB = model.payloads.filter(p => p.options.sessionId === b.sessionId);
    expect(allB).toHaveLength(11);
    expect(JSON.stringify(allB.at(-1)?.context)).toContain("summary");
    expect(JSON.stringify([view, allB])).not.toMatch(/legacy-wake|never-publish/);
    const legacy = legacyView(sc.app.store);
    const board = buildBoard(sc.app.store, sc.get("dots", sc.dotId), sc.clock!.now());
    expect(JSON.stringify([view, model.payloads, board.full, legacy.find("notifications", {}), sc.find("dotMessages"),
      sc.codex.sessions.map(s => [s.input.resume, s.turns])])).not.toContain(marker);
    expect(sc.codex.sessions.some(s => !!s.input.resume)).toBe(false);
    expect(sc.find("dotTurns", { sessionId: b.sessionId })).toHaveLength(11);
  } finally {
    gate.open();
    spy.mockRestore();
    await sc.close();
  }
});

async function legacyMemory(sc: Scenario, text: string) {
  const saved = await dotSubmit(sc, sc.dotId, { type: "memory.create", payload: {
    dotId: sc.dotId, type: "reference", title: "原位置", description: "记录", body: text,
    origin: "self", originRef: null, reason: "核对", by: "dot",
  } });
  if (saved.status !== "accepted") throw new Error(saved.message);
  return (saved.result as { memoryId: string }).memoryId;
}

test("T17 已知编号、搜索、历史、软删除、父单与转发、旧令牌的实时流和旧工具遵守同一边界", async () => {
  const sc = await Scenario.create({ http: true, chief: true });
  const streams: Sse[] = [];
  try {
    const web = await browser(sc);
    const { token } = await activeToken(web, sc, "admin");
    const deleted = await legacyMemory(sc, "deletedLegacy721");
    expect((await dotSubmit(sc, sc.dotId, { type: "memory.delete", payload: { memoryId: deleted, reason: "作废", by: "dot" } })).status).toBe("accepted");
    await sc.settle();
    const cursor = sc.app.store.lastSequence();
    const { a, b } = await orders(sc, web);
    const id = await memory(sc, web, a, { kind: "save", layer: "resource", title: "旧标题", body: marker });
    await memory(sc, web, a, { kind: "edit", id, version: 1, title: marker, body: "/hidden/project/private.txt" });
    expect((await read(sc, web, a, marker)).memories).toHaveLength(1);
    const good = await web.call("GET", query(sc, a) + "&history=" + id);
    expect(good.json).toMatchObject([{ version: 1, body: marker }]);
    const cross = query(sc, { ...b, sessionId: a.sessionId });
    for (const path of [cross, cross + "&q=" + marker, query(sc, b) + "&history=" + id]) {
      const res = await web.call("GET", path);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain(marker);
    }
    for (const action of [{ kind: "delete", id, version: 2 }, { kind: "restore", id, version: 2, from: 1 }]) {
      expect((await web.command("POST", contextPath(sc), { ...b, action })).status).toBe(404);
    }
    for (const q of ["", marker, "旧", "deletedLegacy721"]) expect((await read(sc, web, b, q)).memories).toEqual([]);
    const old = await web.call("GET", "/dots/" + sc.dotId + "/memories?status=live,deleted");
    expect(old.json.items).toMatchObject([{ id: deleted, status: "deleted" }]);
    expect(old.text).not.toContain(marker);

    const stream = await Sse.open(sc, "/api/v1/events?after=" + cursor, { Authorization: "Bearer " + token }, streams);
    expect(stream.status).toBe(200);
    await stream.untilEvent("synchronized");
    const session = await dispatch(sc, a);
    const agentId = session.input.agentId;
    await session.submitReport({ summary: marker + " 报告" });
    session.endTurn();
    await sc.settle();
    expect((await read(sc, web, a)).messages.some(m => m.text.includes(marker))).toBe(true);
    expect(await dotSubmit(sc, sc.dotId, { type: "dot.mail.send", payload: {
      dotId: sc.dotId, toDotId: sc.chiefDotId!, kind: "notice", title: "转交", body: "", forwardReports: [{ agentId }],
    } })).toMatchObject({ status: "rejected", code: "forbidden" });
    expect(await dotSubmit(sc, sc.chiefDotId!, { type: "work_order.create", payload: {
      dotId: sc.chiefDotId!, toDotId: sc.dotId, title: "引用", description: "", acceptanceCriteria: "核实", basedOnWorkOrderId: a.workOrderId,
    } })).toMatchObject({ status: "rejected", code: "forbidden" });
    await sc.run("dot", { type: "work_order.open", payload: { dotId: sc.dotId, title: "ordinary721" } });
    await stream.until(frames => frames.some(f => f.data.includes("ordinary721")));
    expect(JSON.stringify(stream.frames)).not.toContain(marker);
    expect(stream.events().filter(e => e.body.type === "work_order.updated")).toHaveLength(1);
    stream.close();
    const before = await web.call("GET", "/work-orders?managed=1");
    expect(before.text).toContain(marker);
    const dotPath = "/dots/" + sc.dotId;
    const hidden = ["/work-orders/" + a.workOrderId + "?managed=1", "/agents/" + agentId, query(sc, a),
      "/managed-memories", "/managed-memories/" + id + "/history"];
    for (const path of hidden) {
      const result = await bearer(sc, token, "GET", path);
      expect([403, 404]).toContain(result.status);
      expect(result.text).not.toContain(marker);
    }
    const [list, agents, deliveries] = await Promise.all(["/work-orders?managed=1", "/agents", dotPath + "/deliveries"]
      .map(path => bearer(sc, token, "GET", path)));
    expect(list!.json.items).toMatchObject([{ title: "ordinary721" }]);
    expect(agents!.json.items).toEqual([]);
    expect(legacyView(sc.app.store).count("workOrders", {})).toBe(1);
    const mcp = await tool(sc, token, "opendots_work_orders", { action: "list" });
    expect(mcp.text).toContain("ordinary721");
    expect((await tool(sc, token, "opendots_work_orders", { action: "read", workOrderId: a.workOrderId })).isError).toBe(true);
    const replies = [
      await sc.dotTool("memory_view", { memoryId: id }),
      await sc.dotTool("memory_search", { query: "hidden" }),
      await sc.dotTool("agent_read", { agentId, what: "timeline" }),
      await sc.chiefTool("work_order_read", { workOrderId: a.workOrderId }),
    ];
    expect(JSON.stringify([replies, mcp, list!.json, agents!.json, deliveries!.json])).not.toMatch(/scopeA723private|hidden\/project|旧标题/);
    expect((await read(sc, web, a)).memories[0]?.version).toBe(2);
    await memory(sc, web, a, { kind: "delete", id, version: 2 });
    expect((await web.call("GET", query(sc, a) + "&history=" + id)).status).toBe(404);
    expect((await read(sc, web, a, marker)).memories).toEqual([]);
  } finally {
    for (const stream of streams) stream.close();
    await sc.close();
  }
});

function expectPurged(sc: Scenario) {
  const db = sc.app.db;
  for (const { name } of db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")) {
    const rows = db.all('SELECT * FROM "' + name.replaceAll('"', '""') + '"');
    expect(JSON.stringify(rows), name).not.toContain(marker);
  }
  const file = join(sc.app.paths.dataDir, "opendots.db");
  expect(existsSync(file)).toBe(true);
  for (const path of [file, file + "-wal"]) {
    if (existsSync(path)) expect(readFileSync(path).includes(Buffer.from(marker)), path).toBe(false);
  }
  expect(sc.app.store.searchMemories(sc.dotId, marker, { limit: 10 }).hits).toEqual([]);
  expect(db.all("SELECT * FROM managed_memory_fts WHERE managed_memory_fts MATCH ?", marker)).toEqual([]);
  expect(gitObjectsContain(memoryRepoDir(sc, sc.dotId), marker)).toBe(false);
  expect(sc.events("leak.purged")).toHaveLength(1);
}

test("T18 项目经验提升到职责、撤销再共享，紧急清除同步覆盖证据、摘要、两类索引和受控 Git", async () => {
  let sc = await Scenario.create({ http: true });
  try {
    let web = await browser(sc);
    const { a, b } = await orders(sc, web);
    const id = await memory(sc, web, a, { kind: "save", layer: "resource", title: "版本一", body: marker });
    await memory(sc, web, a, { kind: "edit", id, version: 1, title: "核对步骤", body: "/repo/file " + marker });
    const draft = { layer: "role", target: "dot", sourceId: id, sourceVersion: 2 } as const;
    const preview = async () => {
      const res = await web.call("POST", contextPath(sc) + "/preview", { address: a, draft });
      expect(res.status, res.text).toBe(200);
      expect(res.json.body).not.toContain("/repo/file");
      expect(res.json.body).toContain(marker);
      return { ...draft, ...res.json, kind: "share", confirmed: true } as const;
    };
    const first = await preview();
    expect((await web.command("POST", contextPath(sc), { ...a, action: { ...first, confirmed: false } })).status).toBe(400);
    expect((await read(sc, web, b, marker)).memories).toEqual([]);
    expect(sc.app.db.all("SELECT id FROM managed_memories")).toEqual([{ id }]);
    const copy = await memory(sc, web, a, first);
    expect((await read(sc, web, b, marker)).memories).toMatchObject([{ id: copy, editable: false, layer: "role" }]);
    expect((await web.command("POST", "/managed-memories/" + copy + "/delete", { version: 1 })).status).toBe(200);
    expect((await read(sc, web, b, marker)).memories).toEqual([]);
    expect((await web.command("POST", contextPath(sc), { ...a, action: first })).status).toBe(409);
    const second = await memory(sc, web, a, await preview());
    expect((await read(sc, web, b, marker)).memories).toMatchObject([{ id: second }]);
    await legacyMemory(sc, "核对 " + marker);
    await sc.settle();
    expect(gitObjectsContain(memoryRepoDir(sc, sc.dotId), marker)).toBe(true);
    expect(sc.app.store.searchMemories(sc.dotId, marker, { limit: 10 }).hits).toHaveLength(1);
    // B has already used the shared material for acceptance. Clearing its evidence
    // must block reuse, while A can still ask a fresh question about its own history.
    await sc.run("user", { type: "work_order.review", payload: {
      workOrderId: b.workOrderId, revision: 1, criterionId: "r1-c1", status: "passed", evidence: "依据 " + marker,
    } });
    await reply(sc, a, "早期记录 " + marker);
    for (let i = 0; i < 9; i++) await reply(sc, a, "后续 " + i);
    expect(JSON.stringify(sc.model.requests.at(-1))).toContain("summary");
    expect(JSON.stringify(sc.model.requests.at(-1))).toContain("早期记录 " + marker);
    expect((await web.call("GET", query(sc, a) + "&history=" + id)).text).toContain(marker);
    const purge = await web.command("POST", "/maintenance/purge-leak", { values: [marker] });
    expect(purge.status, purge.text).toBe(200);
    await sc.settle();
    expectPurged(sc);
    expect((await read(sc, web, b)).memories).toEqual([]);
    expect((await read(sc, web, a)).memories).toMatchObject([{ id, version: 3 }]);
    expect(sc.get("workOrders", b.workOrderId).managed!.criteria[0]).toMatchObject({
      status: "passed", evidenceClearedAt: expect.any(String),
    });
    sc = await sc.restart({ app: { port: 0 } });
    web = await browser(sc);
    expectPurged(sc);
    expect((await read(sc, web, b)).memories).toEqual([]);
    expect((await read(sc, web, a, marker)).memories).toEqual([]);
    expect((await web.call("GET", query(sc, a) + "&history=" + id)).json).toEqual([]);
    const offset = sc.model.requests.length;
    await reply(sc, a, "重新核对摘录");
    const after = JSON.stringify(sc.model.requests.slice(offset));
    expect(after).toContain("summary");
    expect(after).toContain("早期记录");
    expect(after).not.toContain(marker);
  } finally { await sc.close(); }
});
