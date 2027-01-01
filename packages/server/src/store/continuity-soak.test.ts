// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Command, evidenceControlFingerprint, goalDelivery, historyResultAnswer, type CommandBodyInput, type EventBody, type WorkOrder } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { openDatabase } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { Projector, rebuildProjections } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";

it("C64 reopens a simulated month, replays twice and reconciles each order, cost and outstanding effect", () => {
  const root = mkdtempSync(join(tmpdir(), "od-continuity-")), file = join(root, "soak.sqlite");
  const heavy = process.env.OPENDOTS_OFFLINE_SOAK === "1";
  const n = heavy ? 10000 : 150, ids = Array.from({ length: n }, (_, i) => "wo_long_" + i);
  const bytes = (path: string) => existsSync(path) ? statSync(path).size : 0;
  const usage = { ...fx.infoTask().usage, costUsd: 0.125 };
  const days = 30, replays: number[] = [];
  let count = 0, peakWalBytes = 0;
  const start = performance.now();
  try {
    for (let epoch = 0; epoch <= 3; epoch++) {
      const db = openDatabase(file);
      const project = new Projector(db), store = new SqliteStore(db);
      const emit = (body: EventBody, occurredAt: string) =>
        project.apply(appendEvent(db, { body, occurredAt, eventId: "evt_soak_" + (++count), commandId: null }));
      const check = (day: number) => {
        const costs = store.watchdogWorkOrderCosts(ids.slice(0, Math.floor(n * day / days)));
        let total = 0;
        for (const [id, cost] of costs) {
          if (cost.total !== (id === ids[0] ? day : 1) * 0.125) throw Error("cost drift " + id);
          total += cost.total;
        }
        expect(total).toBe((Math.floor(n * day / days) + day - 1) * 0.125);
        expect(store.get("workOrders", ids[0]!)?.progress).toBe("day " + day);
        expect(db.get("SELECT COUNT(*) AS n, MAX(sequence) AS last FROM events")).toEqual({ n: count, last: count });
        expect(db.all("SELECT effect_id, status, attempt_count FROM effects ORDER BY effect_id")).toEqual([
          { effect_id: "queued", status: "pending", attempt_count: 0 },
          { effect_id: "unknown", status: "running", attempt_count: 1 },
        ]);
        expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
      };
      try {
        if (epoch) check(epoch * 10);
        for (let d = epoch * 10; d < Math.min(days, (epoch + 1) * 10); d++) {
          const now = new Date(Date.UTC(2026, 0, 1 + d)).toISOString();
          db.tx(() => {
            const record = (i: number) => {
              const id = ids[i]!;
              emit({ type: "work_order.updated", payload: fx.workOrder({ id, status: "working", updatedAt: now,
                progress: "day " + (d + 1), managed: { goalId: "goal_" + i, goalTitle: "long", revision: 1,
                  scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] } }) }, now);
              emit({ type: "info_task.updated", payload: fx.infoTask({ id: "info_" + i + "_" + d, workOrderId: id,
                status: "completed", startedAt: now, completedAt: now, updatedAt: now, usage }) }, now);
            };
            for (let i = Math.floor(d * n / days); i < Math.floor((d + 1) * n / days); i++) record(i);
            if (d) record(0);
            else for (const [id, status] of [["queued", "pending"], ["unknown", "running"]] as const)
              db.run("INSERT INTO effects (effect_id,command_id,queue_key,effect_type,payload_json,status,attempt_count,available_at,created_at,updated_at)" +
                " VALUES (?,?,?,?,?,?,?,?,?,?)", id, "cmd_soak", "agent:ag_1", "agent.start", "{}", status, id === "queued" ? 0 : 1, now, now, now);
          });
          peakWalBytes = Math.max(peakWalBytes, bytes(file + "-wal"));
        }
        if (epoch === 3) {
          for (let i = 0; i < 2; i++) {
            const t = performance.now();
            expect(rebuildProjections(db)).toBe(count);
            replays.push(Math.round(performance.now() - t));
            check(days);
            expect(store.watchdogWorkOrders().map(o => o.id).sort()).toEqual([...ids].sort());
          }
        }
      } finally { db.close(); }
    }
    if (heavy) console.log("PASS C64 " + JSON.stringify({ orders: n, days, events: count, reopen: 3,
      totalUsd: (n + days - 1) * 0.125, dbBytes: bytes(file), peakWalBytes, replayMs: replays,
      elapsedMs: Math.round(performance.now() - start), rssBytes: process.memoryUsage().rss }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});


it("X10 simulated 30-day command/persistence chain compacts, reopens, clears source and answers without reviving old work", () => {
  const root = mkdtempSync(join(tmpdir(), "od-x10-")), file = join(root, "chain.sqlite");
  let sequence = 0, allocated = 0, now = "2026-01-01T00:00:00.000Z";
  const issuedEffects: string[] = [], ids = ["x10_source", "x10_child", "x10_independent"];
  let db = openDatabase(file), store = new SqliteStore(db), projector = new Projector(db);
  const emit = (body: EventBody) => projector.apply(appendEvent(db, { body, occurredAt: now,
    eventId: "evt_x10_" + (++sequence), commandId: null }));
  const run = (actor: "user" | "runtime", body: CommandBodyInput) => {
    const command = Command.parse({ actor, commandId: "cmd:x10:" + (++allocated), issuedAt: now, body });
    const output = decide(store, command, { now, newId: kind => kind + "_x10_" + (++allocated) });
    db.tx(() => output.events.forEach(emit));
    // Runtime receipts below are synthetic. No executor, model, network or effect worker is run.
    issuedEffects.push(...output.effects.map(e => e.body.type));
    return output;
  };
  const current = (id: string): WorkOrder => store.get("workOrders", id)!;
  const reopen = () => {
    db.close(); db = openDatabase(file); store = new SqliteStore(db); projector = new Projector(db);
  };
  try {
    emit({ type: "dot.updated", payload: fx.dot({ id: "x10_dot", currentSessionId: "x10_session" }) });
    emit({ type: "dot_session.started", payload: fx.dotSession({ id: "x10_session", dotId: "x10_dot", toolsetVersion: 3 }) });
    for (const id of ids) emit({ type: "work_order.updated", payload: fx.workOrder({ id, dotId: "x10_dot", status: "completed",
      managed: { goalId: "x10_goal", goalTitle: "长期独立成果与来源", revision: 1, scope: { kind: "materials" }, members: ids,
        dependsOn: id === ids[1] ? [ids[0]!] : [], paused: false, history: [],
        criteria: [{ id: "r1-c1", title: "来源可核对", status: "passed", source: "owner", reviewedAt: now,
          evidence: id === ids[0] ? "private-source-to-clear" : "本人已核对本版资料" }] } }) });
    for (let day = 1; day <= 30; day++) {
      now = new Date(Date.UTC(2026, 0, day)).toISOString();
      const independent = current(ids[2]!);
      emit({ type: "work_order.updated", payload: { ...independent, progress: "day " + day, updatedAt: now } });
      emit({ type: "info_task.updated", payload: fx.infoTask({ id: "x10_cost_" + day, workOrderId: independent.id,
        status: "completed", startedAt: now, completedAt: now, updatedAt: now,
        usage: { ...fx.infoTask().usage, costUsd: 0.125 } }) });
      if (day === 10) {
        const { compactionId } = run("user", { type: "dot.compact", payload: { dotId: "x10_dot", trigger: "manual" } }).result as { compactionId: string };
        run("runtime", { type: "dot.compaction.update", payload: { compactionId, status: "swapping", summary: "仅沿用当前范围，禁止发布" } });
        run("runtime", { type: "dot.session.compacted", payload: { compactionId,
          newSession: { systemPrompt: "当前授权需重新核对", tools: [], board: null, toolsetVersion: 3, profileRev: 0, contextTokens: 100 },
          messages: [{ role: "user", message: { role: "user", content: "仅离线核对，不批准新增执行" }, board: null }], seedCount: 1, cutOrdinal: 0 } });
        expect(store.get("dotCompactions", compactionId)?.status).toBe("completed");
        reopen();
      }
      if (day === 20) {
        const oldSessionId = store.get("dots", "x10_dot")!.currentSessionId;
        run("user", { type: "dot.session.start_new", payload: { dotId: "x10_dot" } });
        run("runtime", { type: "dot.session.rotated", payload: { dotId: "x10_dot", oldSessionId,
          newSession: { nonce: "x10freshnonce", systemPrompt: "禁止发布", tools: [], toolsetVersion: 3 } } });
        reopen();
      }
      if (day === 25) {
        const source = current(ids[0]!);
        run("user", { type: "work_order.control", payload: { action: "clear_evidence", workOrderId: source.id,
          revision: 1, criterionId: "r1-c1", confirmed: true, expectedFingerprint: evidenceControlFingerprint(source, "r1-c1")! } });
        expect(current(ids[1]!).managed).toMatchObject({ revision: 2, paused: true });
      }
    }
    const question = "现在依据清除后，哪些结果仍可交付？";
    run("user", { type: "dot.message.send", payload: { dotId: "x10_dot", text: question } });
    const snapshot = () => ({ orders: ids.map(current), dot: store.get("dots", "x10_dot"),
      sessions: store.find("dotSessions", { dotId: "x10_dot" }), compactions: store.find("dotCompactions", { dotId: "x10_dot" }),
      deliveries: store.find("deliveries", { dotId: "x10_dot" }), costs: [...store.watchdogWorkOrderCosts(ids)] });
    const expected = snapshot();
    for (let replay = 0; replay < 2; replay++) {
      expect(rebuildProjections(db)).toBe(sequence);
      expect(snapshot()).toEqual(expected);
      const report = goalDelivery(ids.map(current))!;
      expect(report.delivered).toBe(1);
      expect(report.items.find(i => i.id === ids[0])!.unavailable).toEqual(["来源可核对"]);
      expect(report.items.find(i => i.id === ids[1])!.state).toBe("blocked");
      expect(current(ids[2]!).progress).toBe("day 30");
      expect(store.watchdogWorkOrderCosts([ids[2]!]).get(ids[2]!)?.total).toBe(3.75);
      const answer = historyResultAnswer(current(ids[0]!), question);
      expect(answer).toContain("清除");
      expect(answer).not.toContain("private-source-to-clear");
      expect(current(ids[0]!).managed!.criteria[0]!.evidence).toBeUndefined();
      expect(JSON.stringify(store.find("deliveries", { dotId: "x10_dot" }))).toContain(question);
      expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
    }
    expect(issuedEffects).not.toContain("agent.start");
    expect(issuedEffects).not.toContain("agent.resume");
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
