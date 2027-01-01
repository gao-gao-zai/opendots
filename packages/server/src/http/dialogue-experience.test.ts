// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ExperienceRecord, ExperienceScope } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { createFaux, Gate, gated } from "../dot/testing/faux.ts";
import { ExperienceService } from "../experience/service.ts";
import { FairQueue } from "../runtime/fair-queue.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { SqliteWebSessionStore } from "../store/web-sessions.ts";
import { sessionHashOf } from "./auth.ts";
import type { HttpAppDeps } from "./deps.ts";
import { registerConversationPlans } from "./conversation-plans.ts";
import { registerDialogue } from "./dialogue.ts";
import { apiErrorResponse, HttpError } from "./errors.ts";
import { GoalReceipts } from "./goal-receipts.ts";

interface Captured {
  experience?: { items: { id: string; title: string; body: string }[]; restrictions: string[] };
  question?: string;
}
function payload(context: Parameters<StreamFn>[1]): Captured {
  const message = context.messages.find(row => row.role === "user");
  if (!message || !("content" in message)) return {};
  const content = message.content;
  const text = typeof content === "string" ? content : content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
  try { return JSON.parse(text); } catch { return {}; }
}

async function fixture(projectIds = ["project-A", "project-B"]) {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const clock = { now: () => "2026-12-01T00:00:00.000Z", nowMs: () => Date.parse("2026-12-01T00:00:00.000Z") };
  const sessions = new SqliteWebSessionStore(db), token = "s5-experience-owner";
  sessions.put({ sessionHash: sessionHashOf(token), createdAt: clock.now(), lastSeenAt: clock.now(), expiresAt: "2026-12-02T00:00:00.000Z" });
  const dot = fx.dot({ projectIds });
  projector.upsert("dots", dot); projector.upsert("dotSessions", fx.dotSession());
  for (const id of ["project-A", "project-B"]) projector.upsert("projects", fx.project({ id, name: "同名", rootPath: "/offline/" + id }));
  let next = 0;
  const bus = new CommandBus({ db, store, decide, clock, ids: { newId: kind => kind + ++next } });
  const { faux, streamSimple } = createFaux(), inputs: Captured[] = [];
  const capture: StreamFn = (model, context, options) => { inputs.push(payload(context)); return streamSimple(model, context, options); };
  const queue = new FairQueue(), experience = new ExperienceService({ db, store, clock, redact: text => text });
  const deps = { dialogueQueue: queue, experiences: experience, store, sink: bus, feed: bus, clock, sessions, gate: () => "open",
    goalPlanner: { receipts: new GoalReceipts(db, clock), resolveModel: async () => ({ model: faux.getModel() }), streamSimple: capture, redact: (text: string) => text },
  } as unknown as HttpAppDeps;
  const app = new Hono();
  app.onError((error, c) => error instanceof HttpError ? apiErrorResponse(error.code, error.message) : c.json({ error: "unexpected test error" }, 500));
  registerDialogue(app, deps);
  registerConversationPlans(app, deps);
  const scope = { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
  const base = "/api/v1/dots/" + dot.id + "/dialogue";
  const request = (method: string, path: string, body?: unknown) => app.request("http://localhost" + path, {
    method, headers: { cookie: "od_session=" + token, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const read = async (projectId?: string) => {
    const result = await request("GET", base + "?sessionId=" + encodeURIComponent(scope.sessionId ?? "") + "&contextGeneration=" + scope.contextGeneration +
      (projectId ? "&experienceProjectId=" + encodeURIComponent(projectId) : ""));
    expect(result.status).toBe(200);
    return result.json() as Promise<{ model: { available: boolean; revision: string }; items: { id: string; state: string; answer?: string; error?: string }[] }>;
  };
  const body = async (text: string, id = randomUUID(), extra: { experienceProjectId?: string; reference?: { kind: "reply"; id: string } | { kind: "work_order"; id: string; revision: number }; contextIds?: string[] } = {}) => ({
    ...scope, text, requestId: id, modelRevision: (await read(extra.experienceProjectId)).model.revision, confirmModel: true, ...extra,
  });
  const send = async (text: string, id = randomUUID(), extra: Parameters<typeof body>[2] = {}) => {
    const response = await request("POST", base, await body(text, id, extra));
    expect(response.status).toBe(200); return id;
  };
  const save = (bodyText: string, target: ExperienceScope = { kind: "personal" }, sourceText = "以后保留这个建议") => {
    const draft = experience.preview(dot.id, { address: scope, scope: target, title: "可复用经验", body: bodyText, sourceText });
    return experience.decide(dot.id, draft.id, { address: scope, version: draft.version, action: "save", commandId: "save-" + draft.id });
  };
  const remove = (entry: ExperienceRecord) => experience.deleteSource(dot.id, entry.source.id, scope, entry.source.version, "remove-" + entry.id);
  const close = async () => { await queue.stop(); await bus.idle(); experience.stop(); db.close(); };
  return { db, store, bus, faux, inputs, queue, experience, read, request, send, body, scope, base, dot, save, remove, close };
}

it("已确认经验和当前禁令进入本次确认付费回答的实际 JSON，未确认草案不入模", async () => {
  const f = await fixture();
  try {
    const saved = f.save("experience-marker-confirmed", { kind: "personal" }, "以后只跑离线测试，禁止发布");
    f.experience.preview(f.dot.id, { address: f.scope, scope: { kind: "personal" }, title: "未确认", body: "draft-marker-must-stay-local", sourceText: "这个建议尚未决定" });
    f.faux.setResponses([fauxAssistantMessage("根据已确认建议，先核对离线结果。")]);
    const id = await f.send("建议下一步如何核对？");
    await expect.poll(async () => (await f.read()).items.find(row => row.id === id)?.state).toBe("answered");
    expect(f.inputs).toHaveLength(1);
    expect(f.inputs[0]?.experience?.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: saved.id, body: "experience-marker-confirmed" })]));
    expect(f.inputs[0]?.experience?.restrictions).toEqual(expect.arrayContaining(["只运行离线测试", "禁止新增联网", "禁止发布、部署或合并"]));
    expect(JSON.stringify(f.inputs[0])).not.toContain("draft-marker-must-stay-local");
    expect(f.store.find("agents", {})).toEqual([]);
    expect(f.store.find("requests", {})).toEqual([]);
    expect(f.store.find("dotTurns", {}).filter(turn => turn.purpose === "private_chat")).toHaveLength(1);
  } finally { await f.close(); }
});

it("清除来源后旧回答从 GET 隐藏，重放与显式引用均不再发送模型", async () => {
  const f = await fixture();
  try {
    const saved = f.save("source-dependency-marker");
    f.faux.setResponses([fauxAssistantMessage("answer-derived-from-deleted-source")]);
    const id = await f.send("怎样复核？");
    await expect.poll(async () => (await f.read()).items.find(row => row.id === id)?.answer).toBe("answer-derived-from-deleted-source");
    expect(f.inputs).toHaveLength(1);
    const plans = f.base.replace(/dialogue$/, "plans");
    const preview = { ...f.scope, action: "preview", text: "核对本地依赖", requestId: randomUUID(),
      reference: { kind: "reply", id } };
    const created = await f.request("POST", plans, preview);
    expect(created.status).toBe(200);
    const list = async () => (await f.request("POST", plans, { ...f.scope, action: "list" })).text();
    expect(await list()).toContain("核对本地依赖");
    f.remove(saved);
    expect(await list()).not.toContain("核对本地依赖");
    expect((await f.request("POST", plans, preview)).status).toBe(409);
    const current = await f.read();
    expect(JSON.stringify(current)).not.toContain("answer-derived-from-deleted-source");
    expect(current.items.find(row => row.id === id)?.answer).toBeUndefined();
    const replay = await f.request("POST", f.base, await f.body("怎样复核？", id));
    expect([200, 409]).toContain(replay.status);
    expect(await replay.text()).not.toContain("answer-derived-from-deleted-source");
    for (const extra of [{ reference: { kind: "reply" as const, id } }, { contextIds: [id] }]) {
      const quote = await f.request("POST", f.base, await f.body("继续解释旧回答", randomUUID(), extra));
      expect(quote.status).toBe(409);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.inputs).toHaveLength(1);
  } finally { await f.close(); }
});

it("在途撤销立即中断模型，迟到回答不可见且不会重跑", async () => {
  const f = await fixture(), gate = new Gate();
  try {
    const saved = f.save("inflight-dependency-marker");
    f.faux.setResponses([gated(gate, fauxAssistantMessage("revoked-late-answer-never-visible"))]);
    const id = await f.send("请根据已经确认的建议解释");
    await gate.entered;
    expect(f.inputs).toHaveLength(1);
    f.experience.decide(f.dot.id, saved.id, { address: f.scope, version: saved.version, action: "revoke", commandId: "revoke-in-flight" });
    await expect.poll(() => gate.aborted).toBe(true);
    gate.open();
    await expect.poll(() => f.queue.size()).toBe(0);
    const current = await f.read();
    expect(JSON.stringify(current)).not.toContain("revoked-late-answer-never-visible");
    expect(current.items.find(row => row.id === id)?.answer).toBeUndefined();
    const turns = f.store.find("dotTurns", {}).filter(turn => turn.purpose === "private_chat");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.endedAt).not.toBeNull();
    expect(f.inputs).toHaveLength(1);
  } finally { gate.open(); await f.close(); }
});

it("协调者只引用可见工作事实，不会借用其他 Dot 的任务经验", async () => {
  const f = await fixture();
  try {
    const order = fx.workOrder({ dotId: "specialist", managed: { goalId: "goal", goalTitle: "核对", revision: 1,
      criteria: [], paused: false, history: [], dependsOn: [], scope: { kind: "materials" },
      coordination: { coordinatorId: f.dot.id, origin: { dotId: f.dot.id, sessionId: f.scope.sessionId }, consents: [] } } });
    new Projector(f.db).upsert("workOrders", order);
    f.faux.setResponses([fauxAssistantMessage("只解释记录")]);
    const id = await f.send("解释这条记录", randomUUID(), { reference: { kind: "work_order", id: order.id, revision: 1 } });
    await expect.poll(async () => (await f.read()).items.find(row => row.id === id)?.state).toBe("answered");
    expect(f.inputs[0]?.experience).toBeUndefined();
  } finally { await f.close(); }
});

it("多条长经验不会挤掉用户提问，按完整条目限制附加量", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 8; i++) f.save(String(i) + "字".repeat(3999));
    f.faux.setResponses([fauxAssistantMessage("已解释")]);
    const id = await f.send("怎样核对");
    await expect.poll(async () => (await f.read()).items.find(row => row.id === id)?.state).toMatch(/^(answered|failed)$/);
    expect((await f.read()).items.find(row => row.id === id)?.state).toBe("answered");
    expect(f.inputs[0]?.experience?.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(f.inputs[0]?.experience).length).toBeLessThanOrEqual(24000);
    expect(f.inputs[0]?.experience?.items.every(item => item.body.length === 4000)).toBe(true);
  } finally { await f.close(); }
});

it("同名多个项目只使用显式 experienceProjectId，未选时不猜项目", async () => {
  const f = await fixture();
  try {
    f.save("project-A-only-marker", { kind: "project", projectId: "project-A" });
    f.save("project-B-only-marker", { kind: "project", projectId: "project-B" });
    f.faux.setResponses([fauxAssistantMessage("第一条普通解释"), fauxAssistantMessage("第二条项目解释")]);
    const ordinary = await f.send("解释这个方法");
    await expect.poll(async () => (await f.read()).items.find(row => row.id === ordinary)?.state).toBe("answered");
    expect(JSON.stringify(f.inputs[0])).not.toContain("project-A-only-marker");
    expect(JSON.stringify(f.inputs[0])).not.toContain("project-B-only-marker");
    const chosen = await f.send("按这个项目的建议解释", randomUUID(), { experienceProjectId: "project-A" });
    await expect.poll(async () => (await f.read("project-A")).items.find(row => row.id === chosen)?.state).toBe("answered");
    expect(JSON.stringify(f.inputs[1])).toContain("project-A-only-marker");
    expect(JSON.stringify(f.inputs[1])).not.toContain("project-B-only-marker");
    expect(f.inputs).toHaveLength(2);
  } finally { await f.close(); }
});

it("普通直发不带个人经验或自动推断唯一项目，也不能夹带引用", async () => {
  const f = await fixture(["project-A"]);
  try {
    f.save("personal-only-marker");
    f.save("project-only-marker", { kind: "project", projectId: "project-A" });
    f.faux.setResponses([fauxAssistantMessage("你好！")]);
    const body = { ...await f.body("你好？"), plain: true };
    expect((await f.request("POST", f.base, { ...body, experienceProjectId: "project-A" })).status).toBe(400);
    expect((await f.request("POST", f.base, body)).status).toBe(200);
    await expect.poll(async () => (await f.read()).items.find(row => row.id === body.requestId)?.state).toBe("answered");
    expect(f.inputs).toHaveLength(1);
    expect(f.inputs[0]?.experience).toBeUndefined();
    expect((await f.request("POST", f.base, { ...body, plain: undefined })).status).toBe(409);
  } finally { await f.close(); }
});
