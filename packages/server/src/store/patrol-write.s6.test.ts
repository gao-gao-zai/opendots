// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, type Command, type EventBody, type StoredEvent } from "@opendots/contracts";
import { decide, Draft } from "@opendots/core";
import { CommandBus, type CommandBusDeps } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { listFixture } from "./list-testing.ts";
import { projectionMeta, rebuildProjections } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";

const fixtures: ReturnType<typeof listFixture>[] = [], directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach(f => f.close());
  directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
});
const now = "2026-11-15T00:00:00.000Z", old = "2026-11-14T00:00:00.000Z";
const clock = { now: () => now, nowMs: () => Date.parse(now) };
function setup(file = ":memory:") {
  const f = listFixture({ orders: 0, file });
  fixtures.push(f);
  return f;
}
function busFor(f: ReturnType<typeof setup>, extra: Partial<CommandBusDeps> = {}) {
  let serial = 0;
  return new CommandBus({ db: f.db, store: f.store, decide, clock,
    ids: { newId: kind => "s6_" + kind + "_" + ++serial }, logger: { error: () => {}, warn: () => {} }, ...extra });
}
function seedPatrol(f: ReturnType<typeof setup>, count: number) {
  const agents: Agent[] = [];
  f.db.tx(() => {
    f.projector.upsert("dots", fx.dot({ id: "dot_0", currentSessionId: null, patrol: { seq: 0, lastAt: null } }));
    for (let i = 0; i < count; i++) {
      const id = "s6_agent_" + String(i).padStart(5, "0"), turnId = "s6_turn_" + i;
      const agent = fx.agent({ id, dotId: "dot_0", workOrderId: null, status: "running", runningSince: old,
        updatedAt: old, currentTurnId: turnId, brief: "离线正文".repeat(2048), patrolMark: null });
      agents.push(agent);
      f.projector.upsert("agents", agent);
      f.projector.upsert("agentTurns", fx.agentTurn({ id: turnId, agentId: id, startedAt: old, toolCalls: i + 1 }));
    }
  });
  return agents;
}
const patrol: Command = { commandId: "s6_model_patrol", actor: "watchdog", issuedAt: now,
  body: { type: "watchdog.fire", payload: { rule: "model_patrol", objectId: "dot_0", version: 0, repeat: null } } };

describe("S6 patrol writes retain complete snapshots and durable command boundaries", () => {
  it("keeps one Dot notification, complete marker events, replay, duplicate receipts and WAL/FULL readback", async () => {
    const root = mkdtempSync(join(tmpdir(), "od-s6-patrol-")); directories.push(root);
    const file = join(root, "patrol.sqlite"), f = setup(file), agents = seedPatrol(f, 128);
    const published: StoredEvent[] = [], observed: number[] = [];
    const bus = busFor(f, { onCommitted: info => {
      expect(f.db.inTransaction).toBe(false);
      observed.push(projectionMeta(f.db)!.lastSequence);
      expect(observed.at(-1)).toBe(info.events.at(-1)!.sequence);
    } });
    const off = bus.subscribe(event => published.push(event));
    const get = vi.spyOn(f.store, "get"), run = vi.spyOn(f.db, "run");
    const result = await bus.submit(patrol);
    expect(result.status).toBe("accepted");
    expect(observed).toHaveLength(1);
    expect(get.mock.calls.filter(([collection]) => collection === "agents")).toEqual([]);
    expect(run.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO projection_meta"))).toHaveLength(1);
    const markers = published.filter(event => event.body.type === "agent.updated");
    expect(markers.map(event => event.body.payload)).toEqual(agents.map((agent, i) => ({ ...agent,
      patrolMark: { turnId: agent.currentTurnId, toolCalls: i + 1 } })));
    const deliveries = published.filter(event => event.body.type === "delivery.updated");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.body).toMatchObject({ payload: { dotId: "dot_0", kind: "patrol", attrs: { patrol: "0" } } });
    for (const marker of markers) {
      const body = marker.body;
      if (body.type !== "agent.updated") throw new Error("wrong marker event");
      const journal = f.db.get<{ payload_json: string }>("SELECT payload_json FROM events WHERE sequence=?", marker.sequence)!;
      const projection = f.db.get<{ payload_json: string }>("SELECT payload_json FROM agents WHERE agent_id=?", body.payload.id)!;
      expect(journal.payload_json).toBe(JSON.stringify(body.payload));
      expect(projection.payload_json).toBe(journal.payload_json);
    }
    const sequence = projectionMeta(f.db)!.lastSequence;
    const duplicate = await bus.submit(patrol);
    expect(duplicate).toMatchObject({ status: "accepted", duplicate: true });
    expect(projectionMeta(f.db)!.lastSequence).toBe(sequence);
    expect(observed).toHaveLength(1);
    off();
    get.mockRestore(); run.mockRestore();
    const expectedDot = f.store.get("dots", "dot_0"), expectedAgents = agents.map(agent => f.store.get("agents", agent.id));
    expect(rebuildProjections(f.db)).toBe(published.length);
    expect(projectionMeta(f.db)!.lastSequence).toBe(sequence);
    expect(f.store.get("dots", "dot_0")).toEqual(expectedDot);
    expect(agents.map(agent => f.store.get("agents", agent.id))).toEqual(expectedAgents);
    expect(f.store.find("deliveries", { dotId: "dot_0", kind: "patrol" })).toHaveLength(1);
    expect(f.db.get<{ synchronous: number }>("PRAGMA synchronous")!.synchronous).toBe(2);
    f.close(); fixtures.splice(fixtures.indexOf(f), 1);
    const reopened = openDatabase(file);
    try {
      const store = new SqliteStore(reopened);
      expect(store.receipt(patrol.commandId)).toMatchObject({ status: "accepted", resultSequence: sequence });
      expect(store.get("dots", "dot_0")).toEqual(expectedDot);
      expect(agents.map(agent => store.get("agents", agent.id))).toEqual(expectedAgents);
      expect(store.find("deliveries", { dotId: "dot_0", kind: "patrol" })).toHaveLength(1);
      expect(reopened.get<{ journal_mode: string }>("PRAGMA journal_mode")!.journal_mode).toBe("wal");
      expect(reopened.get<{ synchronous: number }>("PRAGMA synchronous")!.synchronous).toBe(2);
      expect(reopened.get<{ integrity_check: string }>("PRAGMA integrity_check")!.integrity_check).toBe("ok");
    } finally { reopened.close(); }
  });

  it("a failed final cursor write rolls back every marker, event, Dot advance and receipt; same-ID retry succeeds once", async () => {
    const f = setup(), agents = seedPatrol(f, 16), before = f.store.get("dots", "dot_0");
    const bus = busFor(f), published: StoredEvent[] = [];
    const off = bus.subscribe(event => published.push(event));
    const run = f.db.run.bind(f.db);
    let fail = true;
    vi.spyOn(f.db, "run").mockImplementation((sql, ...params) => {
      if (fail && sql.startsWith("INSERT INTO projection_meta")) { fail = false; throw new Error("S6 interrupted cursor"); }
      return run(sql, ...params);
    });
    expect(await bus.submit(patrol)).toMatchObject({ status: "rejected", code: "internal", duplicate: false });
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM events")!.n).toBe(0);
    expect(projectionMeta(f.db)).toBeNull();
    expect(f.store.receipt(patrol.commandId)).toBeNull();
    expect(f.store.get("dots", "dot_0")).toEqual(before);
    expect(agents.map(agent => f.store.get("agents", agent.id))).toEqual(agents);
    expect(f.store.find("deliveries", { dotId: "dot_0", kind: "patrol" })).toEqual([]);
    expect(published).toEqual([]);
    const accepted = await bus.submit(patrol);
    expect(accepted).toMatchObject({ status: "accepted", duplicate: false });
    expect(await bus.submit(patrol)).toMatchObject({ status: "accepted", duplicate: true });
    expect(published.filter(event => event.body.type === "delivery.updated")).toHaveLength(1);
    expect(published.filter(event => event.body.type === "agent.updated")).toHaveLength(agents.length);
    expect(f.store.get("dots", "dot_0")!.patrol).toEqual({ seq: 1, lastAt: now });
    expect(projectionMeta(f.db)!.lastSequence).toBe(published.at(-1)!.sequence);
    off();
  });

  it("reuses only the post-redaction journal JSON and still upcasts historical snapshots", async () => {
    const f = setup(), secret = "private-before-redaction", original = fx.agent({ id: "redacted", brief: secret });
    const bus = busFor(f, {
      decide: () => ({ events: [{ type: "agent.updated", payload: original }], effects: [],
        cancelEffectIds: [], stopRequestedEffectIds: [], result: null }),
      redact: body => body.type === "agent.updated" ? { type: body.type, payload: { ...body.payload, brief: "已脱敏" } } : body,
    });
    expect(await bus.submit(patrol)).toMatchObject({ status: "accepted" });
    const journal = f.db.get<{ payload_json: string }>("SELECT payload_json FROM events ORDER BY sequence LIMIT 1")!;
    const row = f.db.get<{ payload_json: string }>("SELECT payload_json FROM agents WHERE agent_id='redacted'")!;
    expect(journal.payload_json).not.toContain(secret);
    expect(row.payload_json).toBe(journal.payload_json);
    expect(f.store.get("agents", original.id)!.brief).toBe("已脱敏");
    const legacy: Partial<Agent> = { ...fx.agent({ id: "historical" }) };
    delete legacy.runningSince;
    const body: EventBody = { type: "agent.updated", payload: legacy as Agent }, payloadJson = JSON.stringify(body.payload);
    f.db.tx(() => {
      const event = appendEvent(f.db, { eventId: "legacy_event", commandId: null, occurredAt: old, body, payloadJson });
      f.projector.apply(event, { payloadJson });
    });
    expect(f.store.get("agents", "historical")!.runningSince).toBeNull();
    expect(JSON.parse(f.db.get<{ payload_json: string }>("SELECT payload_json FROM events WHERE event_id='legacy_event'")!.payload_json))
      .not.toHaveProperty("runningSince");
    expect(JSON.parse(f.db.get<{ payload_json: string }>("SELECT payload_json FROM agents WHERE agent_id='historical'")!.payload_json))
      .toHaveProperty("runningSince", null);
  });

  it("stream versions include earlier events in the same transaction, and rollback does not consume the next version", () => {
    const f = setup(), first = fx.agent({ id: "stream_agent" }), other = fx.agent({ id: "other_stream" });
    const append = (eventId: string, agent: Agent) => appendEvent(f.db, { eventId, commandId: "stream_command",
      occurredAt: now, body: { type: "agent.updated", payload: agent } });
    const committed = f.db.tx(() => [append("stream_first", first), append("stream_other", other),
      append("stream_second", { ...first, brief: "second snapshot" })]);
    expect(committed.map(event => event.streamVersion)).toEqual([1, 1, 2]);
    expect(committed.map(event => event.sequence)).toEqual(committed.map(event => event.sequence).sort((a, b) => a - b));
    expect(() => f.db.tx(() => {
      expect(append("stream_rollback", first).streamVersion).toBe(3);
      throw new Error("S6 stream rollback");
    })).toThrow("S6 stream rollback");
    const retried = f.db.tx(() => append("stream_rollback", first));
    expect(retried.streamVersion).toBe(3);
    expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM events WHERE stream_kind=? AND stream_id=?",
      retried.streamKind, retried.streamId)!.n).toBe(3);
  });

  it("fixed snapshot writes need no old body while creation-sensitive families retain their original event kinds across repeated writes", () => {
    const f = setup(), get = vi.spyOn(f.store, "get");
    const d = new Draft(f.store, { now, newId: kind => "s6_" + kind });
    d.put("agents", fx.agent({ id: "fresh_agent" }));
    d.put("agents", fx.agent({ id: "fresh_agent", brief: "second write" }));
    d.put("requests", fx.request({ id: "fresh_request" }));
    expect(get).not.toHaveBeenCalled();
    expect(d.output().events).toEqual([
      { type: "agent.updated", payload: fx.agent({ id: "fresh_agent", brief: "second write" }) },
      { type: "request.updated", payload: fx.request({ id: "fresh_request" }) },
    ]);
    const fresh = new Draft(f.store, { now, newId: kind => "s6_" + kind });
    const project = fx.project({ id: "fresh_project" }), dot = fx.dot({ id: "fresh_dot" });
    const session = fx.dotSession({ id: "fresh_session", dotId: dot.id });
    const message = fx.dotMessage({ sessionId: session.id, dotId: dot.id, ordinal: 0 });
    fresh.put("projects", project); fresh.put("projects", { ...project, name: "second write" });
    fresh.put("dots", dot); fresh.put("dots", { ...dot, name: "second write" });
    fresh.put("dotSessions", session); fresh.put("dotSessions", { ...session, status: "ended", endedAt: now });
    fresh.put("dotMessages", message); fresh.put("dotMessages", { ...message, excluded: true });
    expect(fresh.output().events.map(event => event.type)).toEqual([
      "project.created", "dot.created", "dot_session.started", "dot.message.appended",
    ]);
    f.db.tx(() => {
      f.projector.upsert("projects", project); f.projector.upsert("dots", dot);
      f.projector.upsert("dotSessions", session); f.projector.upsert("dotMessages", message);
    });
    const existing = new Draft(f.store, { now, newId: kind => "s6_" + kind });
    existing.put("projects", project); existing.put("dots", dot);
    existing.put("dotSessions", { ...session, status: "ended", endedAt: now });
    existing.put("dotMessages", { ...message, excluded: true });
    expect(existing.output().events.map(event => event.type)).toEqual([
      "project.updated", "dot.updated", "dot_session.ended", "dot.message.excluded",
    ]);
  });
});
