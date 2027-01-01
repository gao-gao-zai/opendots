// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { expect, it } from "vitest";
import type { ActivityPage, WorkOrder } from "@opendots/contracts";
import { openDatabase, type Db } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { SqliteWebSessionStore } from "../store/web-sessions.ts";
import { registerActivity } from "./activity.ts";
import { sessionHashOf } from "./auth.ts";
import type { HttpAppDeps } from "./deps.ts";
import { HttpError } from "./errors.ts";
import { GoalReceipts } from "./goal-receipts.ts";

function fixture() {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), write = new Projector(db);
  const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
  const sessions = new SqliteWebSessionStore(db), token = "owner-activity-test", other = "another-browser";
  for (const t of [token, other]) sessions.put({ sessionHash: sessionHashOf(t), createdAt: clock.now(), lastSeenAt: clock.now(),
    expiresAt: new Date(Date.now()+86400000).toISOString() });
  const receipts = new GoalReceipts(db, clock);
  const app = new Hono();
  app.onError((err) => { if (err instanceof HttpError) return Response.json({ code: err.code }, { status: err.status }); throw err; });
  registerActivity(app, { activityDb: db, store, sessions, clock, goalPlanner: { receipts, redact: (s: string) => s } } as unknown as HttpAppDeps);
  write.upsert("dots", fx.dot());
  const dotId = "dot_1";
  const post = (body: object, resolve = false, browser = token) => app.request("/api/v1/activity/" + (resolve ? "resolve" : "query"), {
    method: "POST", headers: { cookie: "od_session=" + browser, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const read = async (query: object = {}, t = token) => {
    const res = await post({ dotId, ...query }, false, t);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return await res.json() as ActivityPage;
  };
  return { db, store, write, receipts, sessions, token, other, dotId, post, read };
}
const managed = (extra: Partial<NonNullable<WorkOrder["managed"]>> = {}): NonNullable<WorkOrder["managed"]> => ({
  goalId: "goal_1", goalTitle: "检查交付", revision: 1, paused: false, scope: { kind: "materials" }, history: [],
  dependsOn: [], criteria: [{ id: "c", title: "检查一", status: "passed" }], ...extra,
});

it("merges pending requests, scopes counts, and resolves a competing decision without returning its payload", async () => {
  const f = fixture();
  try {
    f.write.upsert("dots", fx.dot({ id: "dot_2", currentSessionId: null }));
    f.write.upsert("workOrders", fx.workOrder({ title: "蓝图", status: "working", managed: managed({ agentId: "ag_1" }) }));
    f.write.upsert("agents", fx.agent({ workOrderId: "wo_1" }));
    f.write.upsert("requests", fx.request({ title: "允许核查吗", body: "PRIVATE-BODY" }));
    f.write.upsert("requests", fx.request({ id: "req_2", agentId: null, dotId: "dot_2", title: "仅别处可见" }));
    const first = await f.read();
    expect(first.counts).toEqual({ running: 0, attention: 1, watching: 0, done: 0 });
    expect(first.items).toMatchObject([{ id: "req_1", kind: "request", orderId: "wo_1", revision: 1 }]);
    expect(JSON.stringify(first)).not.toMatch(/PRIVATE-BODY|仅别处可见/);
    expect((await f.read({ q: "蓝图" })).items).toMatchObject([{ kind: "request", match: "title" }]);
    expect((await f.read({ q: "检查交付" })).items).toMatchObject([{ id: "req_1", match: "title" }]);
    expect((await f.read({ q: "允许核查" })).items).toMatchObject([{ id: "req_1", match: "decision" }]);
    expect((await f.read({ q: "PRIVATE-BODY" })).items).toEqual([]);
    expect((await f.read({ all: true })).counts.attention).toBe(2);
    expect((await f.post({ dotId: f.dotId, kind: "request", id: "req_2" }, true)).status).toBe(404);
    f.write.upsert("requests", fx.request({ title: "允许核查吗", status: "answered", response: "PRIVATE-RESPONSE" }));
    const fresh = await f.post({ dotId: f.dotId, kind: "request", id: "req_1" }, true);
    expect(await fresh.json()).toMatchObject({ item: { status: "answered", bucket: "done" } });
    expect((await f.read()).counts).toMatchObject({ running: 1, attention: 0 });
    expect((await f.read({ q: "核查" })).items[0]).toMatchObject({ status: "answered", match: "decision" });
    expect(f.store.lastSequence()).toBe(0);
  } finally { f.db.close(); }
});

it("updates expired, cleared and replaced sources atomically and never revives a removed source", async () => {
  const f = fixture();
  try {
    const put = (change: Parameters<typeof managed>[0]) => f.write.upsert("workOrders", fx.workOrder({ status: "completed", managed: managed(change) }));
    put({});
    expect((await f.read()).counts.done).toBe(1);
    const base = { id: "c", title: "检查一", status: "passed" as const };
    put({ criteria: [{ ...base, evidenceExpiredAt: "now" }] });
    expect((await f.read()).items[0]).toMatchObject({ bucket: "attention", next: expect.stringContaining("过期") });
    put({ criteria: [{ ...base, evidenceClearedAt: "now" }] });
    expect((await f.read()).items[0]!.next).toContain("清除");
    put({ supersededBy: "wo_2" });
    expect((await f.read()).items).toEqual([]);
    expect((await f.post({ dotId: f.dotId, kind: "order", id: "wo_1" }, true)).status).toBe(404);
    f.db.exec("DELETE FROM work_orders");
    expect(f.db.all("SELECT * FROM activity_invalid_orders")).toEqual([]);
  } finally { f.db.close(); }
});

it("searches only this owner's current conversation and never persists a search copy", async () => {
  const f = fixture();
  try {
    const d = f.store.get("dots", f.dotId)!;
    const log = f.receipts.dialogue(f.token, d.id, { sessionId: d.currentSessionId, contextGeneration: d.contextGeneration ?? 1 });
    const id = randomUUID(), now = Date.now();
    log.put({ id, text: "什么是缓存", answer: "复用结果", createdAt: now, updatedAt: now, state: "answered" }, true);
    const result = await f.read({ q: "复用" });
    expect(result.items).toMatchObject([{ id, match: "dialogue", snippet: "复用结果" }]);
    expect((await f.read({ q: "复用" }, f.other)).items).toEqual([]);
    expect((await f.read()).items).toEqual([]);
    expect((await f.post({})).status).toBe(400);
    const otherDot = { ...d, id: "dot_2", currentSessionId: null };
    f.write.upsert("dots", otherDot);
    const log2 = f.receipts.dialogue(f.token, otherDot.id, { sessionId: null, contextGeneration: d.contextGeneration ?? 1 });
    log2.put({ id, text: "另一个 Dot", answer: "复用另一条", createdAt: now, updatedAt: now, state: "answered" }, true);
    expect((await f.read({ q: "复用", all: true })).items).toHaveLength(2);
    expect(await (await f.post({ dotId: otherDot.id, kind: "dialogue", id }, true)).json()).toMatchObject({ item: { title: "另一个 Dot" } });
    expect((await f.post({ all: true, kind: "dialogue", id }, true)).status).toBe(404);
    f.write.upsert("dots", { ...d, contextGeneration: 2 });
    expect((await f.read({ q: "复用" })).items).toEqual([]);
    f.sessions.delete(sessionHashOf(f.token));
    expect((await f.post({ dotId: d.id, kind: "dialogue", id }, true)).status).toBe(403);
  } finally { f.db.close(); }
});

function seed(db: Db, count: number) {
  db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<${count})
    INSERT INTO all_order_summaries(work_order_id,dot_id,origin,status,updated_at,created_at,title,goal_id,goal_title,
      revision,config_candidate,managed,current,stall_count,stall_level,paused,progress_total,progress_done,deadline_warned)
    SELECT printf('w_%06d',i),'dot_1','user','working','2027-01-01','2027-01-01',printf('项目 %06d',i),'g','检查',
      1,0,1,1,0,0,0,0,0,0 FROM ids`);
}
it("slices 10k indexed rows, yields to cancellation and refuses changed page positions", async () => {
  const f = fixture();
  try {
    seed(f.db, 10_000);
    let yielded = false;
    const pending = f.read();
    setImmediate(() => { yielded = true; });
    const page = await pending;
    expect(yielded).toBe(true);
    expect(page.counts.running).toBe(10_000);
    expect(page.items).toHaveLength(40);
    const next = await f.read({ cursor: page.nextCursor });
    expect(new Set([...page.items, ...next.items].map(i => i.id)).size).toBe(80);
    f.db.exec("UPDATE all_order_summaries SET paused=1 WHERE work_order_id='w_000001'");
    expect((await f.post({ dotId: f.dotId, cursor: page.nextCursor })).status).toBe(409);
    const lost = f.post({ dotId: f.dotId, q: "没有这个匹配项" });
    setImmediate(() => f.sessions.delete(sessionHashOf(f.token)));
    expect((await lost).status).toBe(403);
  } finally { f.db.close(); }
});

it("moves an unpaid turn back to done after reconciliation and omits removed schedules and archived Dots", async () => {
  const f = fixture();
  try {
    f.write.upsert("workOrders", fx.workOrder({ status: "completed", managed: managed() }));
    f.write.upsert("agents", fx.agent({ workOrderId: "wo_1" }));
    const turn = fx.agentTurn({ workOrderId: "wo_1", status: "completed", spend: null });
    f.write.upsert("agentTurns", turn);
    expect((await f.read()).items[0]).toMatchObject({ bucket: "attention", next: expect.stringContaining("费用") });
    f.db.run("UPDATE agent_turns SET cost_source='unmetered' WHERE turn_id=?", turn.id);
    expect((await f.read()).counts.done).toBe(1);
    const now = new Date().toISOString();
    const schedule = { id: "sch_1", dotId: f.dotId, title: "晨报", instruction: "PRIVATE", author: "user", viaTokenId: null,
      schedule: { kind: "once", at: "2031-01-01T00:00" }, timezone: "UTC", catchUp: "once", status: "active",
      nextRunAt: now, seq: 1, lastFiredAt: null, lastDeliveryId: null, firedCount: 0, missedCount: 0, createdBy: "user",
      requestId: null, endsAt: null, createdAt: now, updatedAt: now } as const;
    f.write.upsert("scheduledTasks", schedule);
    const page = await f.read({ bucket: "watching" });
    expect(page.items).toMatchObject([{ kind: "schedule", title: "晨报" }]);
    expect(JSON.stringify(page)).not.toContain("PRIVATE");
    f.write.upsert("scheduledTasks", { ...schedule, status: "deleted" });
    expect((await f.post({ dotId: f.dotId, kind: "schedule", id: schedule.id }, true)).status).toBe(404);
    f.write.upsert("dots", fx.dot({ archivedAt: now }));
    expect((await f.post({ all: true })).status).toBe(200);
    expect((await f.post({ dotId: f.dotId })).status).toBe(404);
  } finally { f.db.close(); }
});
