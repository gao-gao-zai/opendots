// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import type { EventBody, Gate, PlatformQuota, WatchDraft, WatchItem, WatchPage, WatchPreview, WorkOrder } from "@opendots/contracts";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { SqliteWebSessionStore } from "../store/web-sessions.ts";
import { WatchService } from "../watches/service.ts";
import { sessionHashOf } from "./auth.ts";
import type { HttpAppDeps } from "./deps.ts";
import { apiErrorResponse, HttpError } from "./errors.ts";
import { tokenHarness } from "./m5-d-harness.ts";
import { registerWatches } from "./watches.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.parse("2026-12-01T00:00:00Z");
const ENDPOINT = "/api/v1/watches";
const SOURCE_A = "a".repeat(64);
const SOURCE_B = "b".repeat(64);
const cleanup: (() => void)[] = [];

function fixture(enabled = true) {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), write = new Projector(db);
  let now = T0, gate: Gate = "open";
  const clock = { now: () => new Date(now).toISOString(), nowMs: () => now };
  const sessions = new SqliteWebSessionStore(db), token = "synthetic-watch-owner", other = "synthetic-watch-second-owner";
  for (const browser of [token, other]) sessions.put({ sessionHash: sessionHashOf(browser), createdAt: clock.now(),
    lastSeenAt: clock.now(), expiresAt: new Date(T0 + 40 * DAY).toISOString() });
  const dot = fx.dot({ projectIds: ["project-watch"], createdAt: clock.now(), updatedAt: clock.now() });
  write.upsert("dots", dot);
  write.upsert("dotSessions", fx.dotSession());
  write.upsert("projects", fx.project({ id: "project-watch", name: "合成项目", rootPath: "/offline/watch" }));
  let quotas: PlatformQuota[] = [{ id: SOURCE_A, name: "合成账户 A", kind: "runtime", platform: "Codex", status: "ok",
    source: "official", at: clock.now(), detail: "仅本地合成快照", limitedUntil: null, refreshable: true,
    windows: [{ label: "5 小时", unit: "percent", remaining: 80, resetsAt: null }] }];
  const quota = vi.fn(() => structuredClone(quotas));
  const createService = () => new WatchService({ db, store, clock, enabled, open: () => gate === "open", quota, redact: text => text });
  let service = createService();
  const deps = { store, sessions, clock, watches: service, gate: () => gate } as unknown as HttpAppDeps;
  const app = new Hono();
  app.onError((error, c) => error instanceof HttpError ? apiErrorResponse(error.code, error.message)
    : c.json({ error: "unexpected synthetic watch failure" }, 500));
  registerWatches(app, deps);
  const request = (method: string, body?: unknown, browser: string | null = token, path = ENDPOINT) => app.request("http://localhost" + path, {
    method, headers: { ...(browser && { cookie: "od_session=" + browser }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const page = async () => {
    const response = await request("GET", undefined, token, ENDPOINT + "?dotId=" + dot.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json() as Promise<WatchPage>;
  };
  const read = async (id: string) => (await page()).items.find(item => item.id === id)!;
  const draft = (rule: WatchDraft["rule"] = { kind: "quota", sourceId: SOURCE_A, window: "5 小时", unit: "percent", threshold: 20 }, title = "合成关注"): WatchDraft =>
    ({ title, rule, timeZone: "Asia/Shanghai", expiresAt: T0 + 30 * DAY });
  const preview = async (proposal: WatchDraft = draft(), old?: WatchItem) => {
    const response = await request("POST", { action: "preview", dotId: dot.id, text: "", timeZone: proposal.timeZone, draft: proposal,
      ...(old && { id: old.id, revision: old.revision }) });
    expect(response.status).toBe(200);
    return response.json() as Promise<WatchPreview>;
  };
  const createBody = (review: WatchPreview, commandId = randomUUID()) => ({ action: "create", dotId: dot.id,
    draft: review.draft, proof: review.proof, commandId });
  const create = async (proposal: WatchDraft = draft()) => {
    const review = await preview(proposal);
    expect(review.missing).toEqual([]);
    expect(review.proof).not.toBeNull();
    const response = await request("POST", createBody(review));
    expect(response.status).toBe(200);
    return (await response.json() as WatchPage).items[0]!;
  };
  const control = async (action: "pause" | "resume" | "delete" | "read", item: WatchItem, commandId = randomUUID()) =>
    request("POST", { action, dotId: item.dotId, id: item.id, revision: item.revision, commandId });
  const emit = (body: EventBody) => db.tx(() => {
    const event = appendEvent(db, { eventId: randomUUID(), commandId: null, occurredAt: clock.now(), body });
    write.apply(event);
    return event;
  });
  const work = (id: string, status: WorkOrder["status"], extra: Partial<WorkOrder> = {}) => emit({ type: "work_order.updated",
    payload: fx.workOrder({ id, dotId: dot.id, status, title: "synthetic-private-work-title", description: "synthetic-private-work-body",
      createdAt: clock.now(), updatedAt: clock.now(), ...extra }) });
  cleanup.push(() => { service.stop(); db.close(); });
  return { db, store, write, clock, sessions, token, other, dot, quota, deps, request, page, read, draft, preview, createBody, create, control, emit, work,
    get service() { return service; }, advance: (ms: number) => { now += ms; }, setGate: (value: Gate) => { gate = value; },
    setQuota: (remaining: number, patch: Partial<PlatformQuota> = {}) => {
      quotas = [{ ...quotas[0]!, at: clock.now(), status: "ok", windows: [{ label: "5 小时", unit: "percent", remaining, resetsAt: null }], ...patch }];
    },
    restart: () => { service.stop(); service = createService(); deps.watches = service; } };
}

afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function expectNoExecution(f: ReturnType<typeof fixture>) {
  for (const collection of ["agents", "dotTurns", "deliveries", "scheduledTasks", "requests"] as const)
    expect(f.store.find(collection, {})).toEqual([]);
}

describe("S5 watch HTTP owner authorization and signed confirmation", () => {
  it("requires a live owner session and an open startup gate for both reads and changes", async () => {
    const f = fixture();
    const proposal = { action: "preview", dotId: f.dot.id, text: "", timeZone: "Asia/Shanghai", draft: f.draft() };
    for (const browser of [null, "synthetic-invalid-cookie"]) {
      expect((await f.request("GET", undefined, browser)).status).toBe(403);
      expect((await f.request("POST", proposal, browser)).status).toBe(403);
    }
    f.sessions.delete(sessionHashOf(f.token));
    expect((await f.request("GET")).status).toBe(403);
    f.setGate("locked");
    expect((await f.request("GET", undefined, f.other)).status).toBe(403);
    expect((await f.request("POST", proposal, f.other)).status).toBe(403);
    expect(f.quota).not.toHaveBeenCalled();
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_rules")!.n).toBe(0);
    expectNoExecution(f);
  });

  it("rejects a valid admin API token at the full HTTP authorization boundary", async () => {
    const f = fixture();
    await f.create();
    const h = await tokenHarness({ watches: f.service });
    try {
      const token = await h.activeToken("admin");
      f.quota.mockClear();
      const read = await h.bearer("GET", ENDPOINT, token.token);
      expect(read.status).toBeGreaterThanOrEqual(400);
      expect(await read.text()).not.toContain("合成账户 A");
      const proposal = await f.preview();
      f.quota.mockClear();
      expect((await h.bearer("POST", ENDPOINT, token.token, { body: f.createBody(proposal) })).status).toBeGreaterThanOrEqual(400);
      expect(f.quota).not.toHaveBeenCalled();
      expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_rules")!.n).toBe(1);
    } finally { await h.svc.stop(); }
  });

  it("a preview has no durable effect and its proof is bound to the exact draft and owner", async () => {
    const f = fixture();
    const review = await f.preview();
    expect(review.proof).not.toBeNull();
    expect((await f.page()).items).toEqual([]);
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_receipts")!.n).toBe(0);
    const body = f.createBody(review);
    expect((await f.request("POST", { ...body, draft: { ...review.draft, title: "篡改标题" } })).status).toBe(409);
    expect((await f.request("POST", { ...body, draft: { ...review.draft, rule: { ...review.draft.rule, threshold: 99 } } })).status).toBe(409);
    expect((await f.request("POST", body, f.other)).status).toBe(409);
    expect((await f.page()).items).toEqual([]);
    expectNoExecution(f);
  });

  it("rejects changed source identity between preview and approval instead of silently selecting another account", async () => {
    const f = fixture();
    const review = await f.preview();
    f.setQuota(80, { id: SOURCE_B, name: "合成账户 B" });
    expect((await f.request("POST", f.createBody(review))).status).toBe(409);
    expect((await f.page()).items).toEqual([]);
  });

  it("rejects proof replay after a service restart and rejects executable extra fields", async () => {
    const f = fixture();
    const review = await f.preview();
    const body = f.createBody(review);
    expect((await f.request("POST", { ...body, execute: true })).status).toBe(400);
    f.restart();
    expect((await f.request("POST", body)).status).toBe(409);
    expect((await f.page()).items).toEqual([]);
    expectNoExecution(f);
  });

  it("replays the same command once, detects parameter tampering, and does not resurrect a deleted rule", async () => {
    const f = fixture();
    const review = await f.preview(), body = f.createBody(review);
    const firstResponse = await f.request("POST", body);
    expect(firstResponse.status).toBe(200);
    const first = (await firstResponse.json() as WatchPage).items[0]!;
    f.quota.mockClear();
    const repeated = await f.request("POST", body);
    expect(repeated.status).toBe(200);
    expect((await repeated.json() as WatchPage).items.map(item => item.id)).toEqual([first.id]);
    expect(f.quota).not.toHaveBeenCalled();
    expect((await f.request("POST", { ...body, draft: { ...body.draft, title: "同编号异参" } })).status).toBe(409);
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_receipts WHERE command_id=?", body.commandId)!.n).toBe(1);
    expect((await f.control("delete", first)).status).toBe(200);
    f.restart();
    f.quota.mockClear();
    const replayAfterDelete = await f.request("POST", body);
    expect(replayAfterDelete.status).toBe(200);
    expect((await replayAfterDelete.json() as WatchPage).items).toEqual([]);
    expect(f.quota).not.toHaveBeenCalled();
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_rules")!.n).toBe(0);
  });

  it("recovers a lost create reply after re-preview without creating a second watch", async () => {
    const f = fixture();
    const first = f.createBody(await f.preview());
    expect((await f.request("POST", first)).status).toBe(200);
    f.advance(6 * MIN);
    const renewed = f.createBody(await f.preview(first.draft), first.commandId);
    expect(renewed.proof).not.toBe(first.proof);
    expect((await f.request("POST", renewed)).status).toBe(200);
    expect((await f.page()).items).toHaveLength(1);
    expect((await f.request("POST", { ...renewed, draft: { ...first.draft, title: "另一项" } })).status).toBe(409);
  });

  it("one approved preview cannot create another subscription merely by changing its delivery command ID", async () => {
    const f = fixture();
    const review = await f.preview();
    expect((await f.request("POST", f.createBody(review))).status).toBe(200);
    const replay = await f.request("POST", f.createBody(review));
    expect([200, 409]).toContain(replay.status);
    expect((await f.page()).items).toHaveLength(1);
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_rules")!.n).toBe(1);
  });
});

describe("S5 watch HTTP quota reminders and source revocation", () => {
  it("reminds once while low, ignores stale recovery, and rearms only after a fresh recovered sample", async () => {
    const f = fixture();
    f.setQuota(10);
    const created = await f.create();
    const firstNotice = created.notice!;
    expect(firstNotice.text).toContain("低于 20 percent");
    f.advance(MIN);
    f.setQuota(8);
    f.service.tick();
    expect((await f.read(created.id)).notice?.id).toBe(firstNotice.id);
    f.advance(21 * MIN);
    f.setQuota(80, { at: new Date(T0).toISOString(), status: "stale" });
    f.service.tick();
    expect((await f.read(created.id)).notice?.id).toBe(firstNotice.id);
    f.advance(MIN);
    f.setQuota(5);
    f.service.tick();
    expect((await f.read(created.id)).notice?.id).toBe(firstNotice.id);
    f.advance(MIN);
    f.setQuota(20);
    f.service.tick();
    expect((await f.read(created.id)).notice?.id).toBe(firstNotice.id);
    f.advance(MIN);
    f.setQuota(19);
    f.service.tick();
    const again = await f.read(created.id);
    expect(again.notice?.id).not.toBe(firstNotice.id);
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_notices WHERE watch_id=?", created.id)!.n).toBe(1);
    expect(again.gap).not.toBeNull();
    expectNoExecution(f);
  });

  it("preserves the low latch, notice/read flag and current list across a service restart", async () => {
    const f = fixture();
    f.setQuota(10);
    const created = await f.create();
    expect((await f.control("read", created)).status).toBe(200);
    const before = await f.page();
    expect(before.items[0]!.notice?.read).toBe(true);
    f.restart();
    expect(await f.page()).toEqual(before);
    f.advance(MIN);
    f.setQuota(5);
    f.service.tick();
    const current = await f.read(created.id);
    expect(current.notice?.id).toBe(created.notice!.id);
    expect(current.notice?.read).toBe(true);
    expect(current.status).toBe("active");
  });

  it("revokes the original source after an account/login source ID changes and stops future quota reads", async () => {
    const f = fixture();
    f.setQuota(10);
    const created = await f.create();
    f.advance(MIN);
    f.setQuota(5, { id: SOURCE_B, name: "合成账户 B" });
    f.service.tick();
    const revoked = await f.read(created.id);
    expect(revoked.status).toBe("revoked");
    expect(revoked.rule).toEqual(created.rule);
    expect(revoked.notice).toBeNull();
    f.quota.mockClear();
    f.advance(10 * MIN);
    f.service.tick();
    f.service.revalidate();
    expect(f.quota).not.toHaveBeenCalled();
    expectNoExecution(f);
  });

  it("shares a single passive quota read across multiple due rules without starting an execution", async () => {
    const f = fixture();
    const first = await f.create(f.draft(undefined, "关注一"));
    const second = await f.create(f.draft(undefined, "关注二"));
    f.advance(MIN);
    f.setQuota(10);
    f.quota.mockClear();
    f.service.tick();
    expect(f.quota).toHaveBeenCalledTimes(1);
    expect((await f.read(first.id)).notice).not.toBeNull();
    expect((await f.read(second.id)).notice).not.toBeNull();
    expectNoExecution(f);
  });

  it.each(["pause", "delete"] as const)("%s removes pending notices and prevents further source reads", async action => {
    const f = fixture();
    f.setQuota(10);
    const created = await f.create();
    const response = await f.control(action, created);
    expect(response.status).toBe(200);
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_notices")!.n).toBe(0);
    f.quota.mockClear();
    f.advance(10 * MIN);
    f.setQuota(1);
    f.service.tick();
    f.service.revalidate();
    await f.page();
    expect(f.quota).not.toHaveBeenCalled();
    if (action === "pause") expect((await f.read(created.id)).status).toBe("paused");
    else expect((await f.page()).items).toEqual([]);
    expectNoExecution(f);
  });

  it("does not reset the same threshold latch on pause/resume and rejects stale version controls", async () => {
    const f = fixture();
    f.setQuota(10);
    const created = await f.create();
    expect((await f.control("pause", created)).status).toBe(200);
    const paused = await f.read(created.id);
    expect((await f.control("resume", created)).status).toBe(409);
    f.advance(MIN);
    f.setQuota(5);
    expect((await f.control("resume", paused)).status).toBe(200);
    const resumed = await f.read(created.id);
    expect(resumed.status).toBe("active");
    expect(resumed.notice).toBeNull();
    f.advance(MIN);
    f.setQuota(80);
    f.service.tick();
    f.advance(MIN);
    f.setQuota(1);
    f.service.tick();
    expect((await f.read(created.id)).notice).not.toBeNull();
    expectNoExecution(f);
  });
});

describe("S5 watch HTTP events use real durable event shapes", () => {
  it("ignores historical events, coalesces current work updates, and deduplicates later scans", async () => {
    const f = fixture();
    f.work("wo-old", "completed");
    const draft = f.draft({ kind: "event", projectId: null, filter: "changes" });
    const created = await f.create(draft);
    expect(created.notice).toBeNull();
    f.advance(MIN);
    f.work("wo-a", "working");
    f.work("wo-a", "completed");
    const latest = f.work("wo-b", "failed");
    const stored = f.db.get<{ event_type: string; id: string; at: string }>(
      "SELECT event_type,json_extract(payload_json,'$.id') AS id,occurred_at AS at FROM events WHERE sequence=?", latest.sequence)!;
    expect(stored).toEqual({ event_type: "work_order.updated", id: "wo-b", at: f.clock.now() });
    f.quota.mockClear();
    f.service.tick();
    const current = await f.read(created.id);
    expect(current.notice?.text).toContain("合并 2 项变化");
    expect(current.notice?.text).toContain("需要核对");
    expect(current.notice?.text).not.toMatch(/synthetic-private-work-title|synthetic-private-work-body/);
    expect(f.quota).not.toHaveBeenCalled();
    const noticeId = current.notice!.id;
    f.advance(MIN);
    f.service.tick();
    expect((await f.read(created.id)).notice?.id).toBe(noticeId);
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_notices WHERE watch_id=?", created.id)!.n).toBe(1);
    f.advance(MIN);
    f.work("wo-c", "completed");
    f.service.tick();
    expect((await f.read(created.id)).notice?.id).not.toBe(noticeId);
    expectNoExecution(f);
  });

  it("issues watches consider the latest state of each incident and ignore non-work events", async () => {
    const f = fixture();
    const created = await f.create(f.draft({ kind: "event", projectId: null, filter: "issues" }));
    f.advance(MIN);
    f.work("wo-recovered", "failed");
    f.work("wo-recovered", "completed");
    f.emit({ type: "dot.updated", payload: { ...f.dot, updatedAt: f.clock.now() } });
    f.service.tick();
    expect((await f.read(created.id)).notice).toBeNull();
    f.advance(MIN);
    f.work("wo-issue", "input_required");
    f.service.tick();
    expect((await f.read(created.id)).notice?.text).toContain("需要核对");
    expectNoExecution(f);
  });

  it("retains one open incident across restart, rearms after recovery, ignores confirmed recoveries", async () => {
    const f = fixture();
    const created = await f.create(f.draft({ kind: "event", projectId: null, filter: "issues" }));
    f.advance(MIN);
    f.work("wo", "input_required");
    f.service.tick();
    const first = await f.read(created.id);
    expect(first.notice).not.toBeNull();
    f.restart();
    f.advance(MIN);
    f.work("wo", "input_required", { description: "更新说明" });
    f.service.tick();
    expect((await f.read(created.id)).notice).toEqual(first.notice);
    f.advance(MIN);
    f.work("wo", "working");
    f.work("wo", "input_required");
    f.service.tick();
    const second = await f.read(created.id);
    expect(second.notice?.id).not.toBe(first.notice!.id);
    const recovery = { detectedAt: f.clock.now(), turnId: "turn", effectId: "effect" };
    const managed = { goalId: "goal", goalTitle: "检查", revision: 1, criteria: [], paused: false,
      history: [], dependsOn: [], scope: { kind: "materials" as const }, recovery };
    f.advance(MIN);
    f.work("wo-resume", "working", { managed });
    f.service.tick();
    const third = await f.read(created.id);
    expect(third.notice?.id).not.toBe(second.notice!.id);
    f.advance(MIN);
    f.work("wo-resume", "working", { managed: { ...managed, recovery: { ...recovery, confirmedAt: f.clock.now() } } });
    f.service.tick();
    expect((await f.read(created.id)).notice).toEqual(third.notice);
    expect((await f.control("delete", third)).status).toBe(200);
    expect(f.db.all("SELECT * FROM watch_issues")).toEqual([]);
  });

  it("reconciles an issue that recovered during pause before the next genuine incident", async () => {
    const f = fixture();
    const created = await f.create(f.draft({ kind: "event", projectId: null, filter: "issues" }));
    f.advance(MIN);
    f.work("wo", "input_required");
    f.service.tick();
    const initial = await f.read(created.id);
    expect(initial.notice).not.toBeNull();
    expect((await f.control("pause", initial)).status).toBe(200);
    f.advance(MIN);
    f.work("wo", "working");
    expect((await f.control("resume", await f.read(created.id))).status).toBe(200);
    expect((await f.read(created.id)).notice).toBeNull();
    f.restart();
    f.advance(MIN);
    f.work("wo", "input_required");
    f.service.tick();
    const next = await f.read(created.id);
    expect(next.notice).not.toBeNull();
    expect(next.notice?.id).not.toBe(initial.notice!.id);
  });

  it("keeps event watermarks and a coalesced notice through restart, then accepts genuinely new events", async () => {
    const f = fixture();
    const created = await f.create(f.draft({ kind: "event", projectId: null, filter: "changes" }));
    f.advance(MIN);
    f.work("wo-before-restart", "completed");
    f.service.tick();
    const first = await f.read(created.id);
    const persisted = f.db.get<{ value_json: string }>("SELECT value_json FROM watch_rules WHERE id=?", created.id)!.value_json;
    f.restart();
    expect(await f.read(created.id)).toEqual(first);
    f.advance(MIN);
    f.service.tick();
    expect((await f.read(created.id)).notice?.id).toBe(first.notice!.id);
    expect(JSON.parse(f.db.get<{ value_json: string }>("SELECT value_json FROM watch_rules WHERE id=?", created.id)!.value_json).state.eventWatermark)
      .toBe(JSON.parse(persisted).state.eventWatermark);
    f.advance(MIN);
    f.work("wo-after-restart", "failed");
    f.service.tick();
    expect((await f.read(created.id)).notice?.id).not.toBe(first.notice!.id);
  });

  it("permission-only revalidation does not consume new events before the scheduled event scan", async () => {
    const f = fixture();
    const created = await f.create(f.draft({ kind: "event", projectId: null, filter: "changes" }));
    const state = () => JSON.parse(f.db.get<{ value_json: string }>("SELECT value_json FROM watch_rules WHERE id=?", created.id)!.value_json).state;
    const before = state().eventWatermark;
    f.advance(MIN);
    f.work("wo-after-auth-check", "failed");
    f.quota.mockClear();
    f.service.revalidate();
    expect(state().eventWatermark).toBe(before);
    expect((await f.read(created.id)).notice).toBeNull();
    f.service.tick();
    expect((await f.read(created.id)).notice?.text).toContain("需要核对");
    expect(state().eventWatermark).toBeGreaterThan(before);
    expect(f.quota).not.toHaveBeenCalled();
  });

  it.each(["pause", "delete"] as const)("%s prevents event-body reads and subsequent reminders", async action => {
    const f = fixture();
    const created = await f.create(f.draft({ kind: "event", projectId: null, filter: "changes" }));
    expect((await f.control(action, created)).status).toBe(200);
    f.advance(MIN);
    f.work("wo-after-stop", "failed");
    const reads = vi.spyOn(f.db, "all");
    f.quota.mockClear();
    f.service.tick();
    f.service.revalidate();
    expect(reads.mock.calls.some(([sql]) => /FROM events\b/.test(sql))).toBe(false);
    reads.mockRestore();
    expect(f.quota).not.toHaveBeenCalled();
    const page = await f.page();
    if (action === "pause") expect(page.items[0]).toMatchObject({ status: "paused", notice: null });
    else expect(page.items).toEqual([]);
    expectNoExecution(f);
  });
});
