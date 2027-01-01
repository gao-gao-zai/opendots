// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DotBrainDriver } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { FairQueue } from "../runtime/fair-queue.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { SqliteWebSessionStore } from "../store/web-sessions.ts";
import { sessionHashOf } from "./auth.ts";
import type { HttpAppDeps } from "./deps.ts";
import { registerDialogue } from "./dialogue.ts";
import { apiErrorResponse, HttpError } from "./errors.ts";
import { externalAnswers } from "./external-answers.ts";
import { planGoal, privateChat, registerGoalPreview } from "./goal-preview.ts";
import { GoalReceipts } from "./goal-receipts.ts";

async function fixture(kind: "codex" | "claude", answer: NonNullable<DotBrainDriver["answer"]>) {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const clock = { now: () => "2026-11-15T00:00:00.000Z", nowMs: () => Date.parse("2026-11-15T00:00:00.000Z") };
  const sessions = new SqliteWebSessionStore(db), token = "offline-owner";
  sessions.put({ sessionHash: sessionHashOf(token), createdAt: clock.now(), lastSeenAt: clock.now(), expiresAt: "2026-11-16T00:00:00.000Z" });
  const rt = fx.agentRuntime({ kind, id: "rt:" + kind, source: "builtin", launch: null, defaultModel: "m",
    status: { state: "ready", version: "1", dotToolCheck: { ok: true, version: "1", model: "m", configFingerprint: "x", visibleTools: [], checkedAt: clock.now() } },
    ...(kind === "claude" && { modelApi: { upstreamUrl: "https://offline.invalid", secretName: "offline", useProxy: true } }) });
  const dot = fx.dot({ model: null, role: "chief", brain: { kind, model: "m", runtimeId: rt.id, effort: "high", contextWindow: null, readOnlyCommandsAck: true } });
  projector.upsert("agentRuntimes", rt);
  projector.upsert("dots", dot);
  projector.upsert("dotSessions", fx.dotSession({ brain: dot.brain }));
  let n = 0, revision = "original";
  const bus = new CommandBus({ db, store, decide, clock, ids: { newId: k => k + ++n } });
  const dir = await mkdtemp(join(tmpdir(), "od-isolated-"));
  const queue = new FairQueue(), open = vi.fn(), summarize = vi.fn(), resolveModel = vi.fn();
  const driver = { open, summarize, answer };
  const proxy = vi.fn(() => ({ requests: 1, inputTokens: 120, outputTokens: 11, costUsd: 0.03, cacheReadTokens: 2,
    cacheWriteTokens: 0, cacheWrite1hTokens: 0, unpricedRequests: 0, model: "m", priceRef: null }));
  const deps = { dialogueQueue: queue, store, sink: bus, feed: bus, clock, sessions, gate: () => "open", goalPlanner: {
    receipts: new GoalReceipts(db, clock), resolveModel, redact: (s: string) => s,
    external: externalAnswers({ tmpDir: dir, store, credentialRevision: () => revision, modelProxy: { dotSessionUsage: proxy },
      brains: { codex: null, claude: null, [kind]: driver } }),
  } } as unknown as HttpAppDeps;
  const app = new Hono();
  app.onError((e, c) => e instanceof HttpError ? apiErrorResponse(e.code, e.message) : c.json({}, 500));
  registerDialogue(app, deps);
  registerGoalPreview(app, deps);
  const scope = { sessionId: dot.currentSessionId, contextGeneration: 1 };
  const base = "/dots/" + dot.id + "/dialogue";
  const request = (path: string, body?: unknown) => app.request("http://localhost/api/v1" + path, {
    method: body ? "POST" : "GET", headers: { cookie: "od_session=" + token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const read = async () => (await request(base + "?sessionId=dss_1&contextGeneration=1")).json() as Promise<{
    model: { revision: string }; items: { state: string; error?: string }[];
  }>;
  const message = async () => ({ ...scope, text: "你好?", requestId: randomUUID(), plain: true, confirmModel: true, modelRevision: (await read()).model.revision });
  const close = async () => {
    await queue.stop();
    await bus.idle();
    try {
      expect([open, summarize, resolveModel].map(fn => fn.mock.calls.length)).toEqual([0, 0, 0]);
      for (const table of ["agents", "workOrders", "requests"] as const) expect(store.find(table, {})).toHaveLength(0);
      expect(await readdir(dir)).toEqual([]);
    } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
  };
  return { dot, rt, store, deps, read, request, message, base, projector, close, proxy, rotate: () => { revision = "rotated"; } };
}

it.each(["codex", "claude"] as const)("%s answers once outside the active Dot session and cannot execute a proposal", async kind => {
  const answer = vi.fn<NonNullable<DotBrainDriver["answer"]>>(async (input, s) => {
    expect(input).toMatchObject({ model: "m", effort: "high", readOnlyFallback: false, sessionId: expect.stringMatching(/^managed:chat:/) });
    expect(await readdir(input.dirs.cwd)).toEqual([]);
    expect(s.prompt).toBe("你好?");
    s.beforeSend();
    s.onUsage({ inputTokens: 9, outputTokens: 3, costSource: "unmetered" });
    return JSON.stringify({ intent: "answer", reply: "你好！" });
  });
  const f = await fixture(kind, answer);
  try {
    expect((await f.read()).model).toMatchObject({ available: true, brain: kind, confirmationRequired: false });
    const body = await f.message();
    expect((await f.request(f.base, body)).status).toBe(200);
    await expect.poll(async () => (await f.read()).items[0]).toMatchObject({ state: "answered", answer: "你好！" });
    expect((await f.request(f.base, body)).status).toBe(200);
    expect(answer).toHaveBeenCalledOnce();
    expect(existsSync(answer.mock.calls[0]![0].dirs.stateDir)).toBe(false);
    const turn = f.store.find("dotTurns", {})[0]!;
    expect(turn).toMatchObject({ modelRequests: 1, toolCalls: 0, errorKind: null, purpose: "private_chat",
      ...(kind === "claude" ? { costSource: "proxy_estimate", inputTokens: 120, costUsd: 0.03 } : { costSource: "unmetered", inputTokens: 9 }) });
    if (kind === "claude") expect(f.proxy).toHaveBeenCalledWith(f.dot.id, turn.sessionId);
    const chat = privateChat(f.deps, f.deps.goalPlanner!);
    await expect(chat(f.dot.id, "hi", false, "remote", new AbortController().signal, () => true)).rejects.toThrow();
    expect(answer).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it("rechecks the credential at send time and does not count an unsubmitted question", async () => {
  let sent = false;
  const f = await fixture("claude", async (_, s) => {
    f.rotate(); s.beforeSend(); sent = true; return "ignored";
  });
  try {
    const body = await f.message();
    expect((await f.request(f.base, body)).status).toBe(200);
    await expect.poll(async () => (await f.read()).items[0]?.error).toContain("未发送");
    expect(sent).toBe(false);
    expect(f.store.find("dotTurns", {})[0]).toMatchObject({ modelRequests: 0, errorKind: "other" });
    expect((await f.request(f.base, { ...body, requestId: randomUUID() })).status).toBe(409);
  } finally { await f.close(); }
});

it("a failed Codex tool check cannot use a stored read-only exception", async () => {
  const answer = vi.fn();
  const f = await fixture("codex", answer);
  try {
    const message = await f.message();
    f.projector.upsert("agentRuntimes", { ...f.rt, status: { ...f.rt.status, dotToolCheck: { ...f.rt.status.dotToolCheck!, ok: false } } });
    expect((await f.read()).model).toMatchObject({ available: false });
    expect((await f.request(f.base, message)).status).toBe(409);
    expect(answer).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("the chief can draft a plan for its owner without issuing commands or enabling the private messaging channel", async () => {
  const answer = vi.fn<NonNullable<DotBrainDriver["answer"]>>(async (input, s) => {
    expect(input.sessionId).toMatch(/^managed:preview:/);
    s.beforeSend();
    return JSON.stringify({ title: "登录页", questions: [], items: [{ title: "设计", description: "绘制草图", criteria: ["可预览"], candidate: null, dependsOn: [] }] });
  });
  const f = await fixture("codex", answer);
  try {
    const body = { commandId: randomUUID(), prompt: "给项目加一个登录页" };
    await expect(planGoal(f.deps, body, new AbortController().signal, () => true, () => true)).rejects.toThrow();
    const res = await f.request("/goals/preview", body);
    expect(await res.json()).toMatchObject({ title: "登录页" });
    expect((await f.request("/goals/preview", body)).status).toBe(200);
    expect(answer).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});
