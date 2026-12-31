// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CommandBody } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { FairQueue } from "../runtime/fair-queue.ts";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { createFaux, Gate, gated } from "../dot/testing/faux.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { SqliteWebSessionStore } from "../store/web-sessions.ts";
import { sessionHashOf } from "./auth.ts";
import type { HttpAppDeps } from "./deps.ts";
import { registerDialogue } from "./dialogue.ts";
import { GoalReceipts } from "./goal-receipts.ts";

async function fixture() {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const clock = { now: () => "2026-11-15T00:00:00.000Z", nowMs: () => Date.parse("2026-11-15T00:00:00.000Z") };
  const sessions = new SqliteWebSessionStore(db), token = "s3-owner-token";
  sessions.put({ sessionHash: sessionHashOf(token), createdAt: clock.now(), lastSeenAt: clock.now(), expiresAt: "2026-11-16T00:00:00.000Z" });
  const dot = fx.dot(); projector.upsert("dots", dot); projector.upsert("dotSessions", fx.dotSession());
  let n = 0;
  const bus = new CommandBus({ db, store, decide, clock, ids: { newId: kind => kind + ++n } });
  expect(await bus.submit({ commandId: "background", actor: "runtime", issuedAt: clock.now(), body: CommandBody.parse({
    type: "dot.turn.record", payload: { dotId: dot.id, sessionId: dot.currentSessionId!, dotTurnId: "background-turn", phase: "start", purpose: "batch" },
  }) })).toMatchObject({ status: "accepted" });
  const { faux, streamSimple } = createFaux();
  const queue = new FairQueue();
  const deps = { dialogueQueue: queue, store, sink: bus, feed: bus, clock, sessions, gate: () => "open", goalPlanner: {
    receipts: new GoalReceipts(db, clock), resolveModel: async () => ({ model: faux.getModel() }), streamSimple, redact: (s: string) => s,
  } } as unknown as HttpAppDeps;
  const app = new Hono(); registerDialogue(app, deps);
  const scope = { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
  const base = "/api/v1/dots/" + dot.id + "/dialogue";
  const request = (method: string, path: string, body?: unknown) => app.request("http://localhost" + path, {
    method, headers: { cookie: "od_session=" + token, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const read = async () => (await request("GET", base + "?sessionId=" + encodeURIComponent(scope.sessionId ?? "") + "&contextGeneration=" + scope.contextGeneration)).json() as Promise<{
    model: { available: boolean; revision: string }; items: { id: string; state: string; answer?: string; error?: string }[];
  }>;
  const send = async (text: string, id = randomUUID()) => {
    const model = (await read()).model;
    const res = await request("POST", base, { ...scope, text, requestId: id, modelRevision: model.revision, confirmModel: true });
    expect(res.status).toBe(200); return id;
  };
  return { db, store, bus, faux, queue, deps, read, send, request, scope, base, dot, clock };
}

it("accepts unrelated knowledge questions beside a background turn and exposes queued/cancelled receipts without creating execution", async () => {
  const f = await fixture(), gate = new Gate();
  try {
    f.faux.setResponses([gated(gate, fauxAssistantMessage("缓存保存可复用的结果。"))]);
    expect((await f.read()).model.available).toBe(true);
    const first = await f.send("解释缓存是什么"); await gate.entered;
    const cancelled = await f.send("这个问题稍后再答");
    expect((await f.read()).items.find(item => item.id === first)?.state).toBe("answering");
    expect((await f.read()).items.find(item => item.id === cancelled)?.state).toBe("queued");
    expect((await f.request("POST", f.base + "/" + cancelled + "/cancel", f.scope)).status).toBe(200);
    await f.send("这个问题稍后再答", cancelled);
    expect((await f.read()).items.find(item => item.id === cancelled)?.state).toBe("cancelled");
    expect(f.store.find("dotTurns", { dotId: f.dot.id }).filter(turn => turn.purpose === "private_chat")).toHaveLength(1);
    expect(gate.aborted).toBe(false);
    gate.open();
    await expect.poll(async () => (await f.read()).items.find(item => item.id === first)?.answer).toBe("缓存保存可复用的结果。");
    expect(f.store.get("dots", f.dot.id)!.status).toBe("running");
    expect(f.store.get("dotTurns", "background-turn")!.endedAt).toBeNull();
    expect(f.store.find("dotTurns", { dotId: f.dot.id }).filter(turn => turn.purpose === "private_chat")).toHaveLength(1);
    expect(f.store.find("agents", {})).toEqual([]);
    expect(f.store.find("deliveries", {})).toEqual([]);
  } finally { gate.open(); await f.bus.idle(); f.db.close(); }
});

it("accepts a stop while the independent model is blocked and never starts a cancelled queued question", async () => {
  const f = await fixture(), gate = new Gate();
  try {
    f.faux.setResponses([gated(gate, fauxAssistantMessage("不应披露的迟到回答"))]);
    const first = await f.send("另一个普通问题"); await gate.entered;
    const cancelled = await f.send("不要发出这一条");
    await f.request("POST", f.base + "/" + cancelled + "/cancel", f.scope);
    expect(await f.bus.submit({ commandId: "stop", actor: "user", issuedAt: f.clock.now(), body: CommandBody.parse({ type: "dot.pause", payload: { dotId: f.dot.id } }) })).toMatchObject({ status: "accepted" });
    expect(f.store.get("dots", f.dot.id)!.status).toBe("paused");
    // The stop reaches the in-flight model without waiting for its normal result.
    await expect.poll(() => gate.aborted).toBe(true);
    await expect.poll(async () => (await f.read()).items.find(item => item.id === first)?.state).toBe("failed");
    expect((await f.read()).items.find(item => item.id === first)?.answer).toBeUndefined();
    expect((await f.read()).items.find(item => item.id === cancelled)?.state).toBe("cancelled");
    const turns = f.store.find("dotTurns", { dotId: f.dot.id }).filter(turn => turn.purpose === "private_chat");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ modelRequests: 1, errorKind: "other" });
    expect(turns[0]!.endedAt).not.toBeNull();
  } finally { gate.open(); await f.bus.idle(); f.db.close(); }
});

it("bounds shutdown for a provider ignoring abort and never commits a late answer", async () => {
  const f = await fixture();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const blocked = new Promise<never>((_, reject) => { release = () => reject(Error("late provider failure")); });
  f.deps.goalPlanner!.streamSimple = () => { entered(); return blocked; };
  try {
    const id = await f.send("解释缓存是什么");
    await started;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const drained = f.queue.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    await drained;
    vi.useRealTimers();
    expect(f.queue.deadline.aborted).toBe(true);
    const readTurn = () => f.store.find("dotTurns", { dotId: f.dot.id }).filter(t => t.purpose === "private_chat");
    const turns = readTurn();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ modelRequests: 1, errorKind: "other" });
    expect(turns[0]!.endedAt).not.toBeNull();
    expect((await f.read()).items.find(item => item.id === id)?.state).toBe("failed");
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(readTurn()).toEqual(turns);
  } finally { vi.useRealTimers(); await f.bus.idle(); f.db.close(); }
});
