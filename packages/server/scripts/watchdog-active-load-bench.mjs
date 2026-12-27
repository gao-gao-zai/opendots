// SPDX-License-Identifier: GPL-3.0-or-later
// Independent C62/C63 bench. Existing watchdog-load-bench.mjs stays unchanged.
// From a prepared offline checkout on tyy32:
// node packages/server/scripts/watchdog-active-load-bench.mjs --scenario all --agents 10000 --requests 20000 --rounds 3
// S15 adds interleaved durable owner pauses to C63 (default 3 per round).
// --pause-samples 0 reproduces the S14 workload; existing output keys remain.
// --source-db /path/to/S13-synthetic.sqlite copies a consistent SQLite backup;
// all seed/churn/pause/reminder writes target the disposable copy, never source.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { parseArgs } from "node:util";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { CommandBus } from "../src/bus/command-bus.ts";
import { listFixture } from "../src/store/list-testing.ts";
import { fx } from "../src/store/fixtures.ts";
import { TABLES } from "../src/store/tables.ts";
import { evaluateWatchdog, evaluateWatchdogAsync } from "../src/watchdog/rules.ts";
import { Watchdog } from "../src/watchdog/watchdog.ts";
import { InMemoryActivityTracker } from "../src/watchdog/activity.ts";

const { values } = parseArgs({ options: {
  scenario: { type: "string", default: "all" }, agents: { type: "string", default: process.env.OD_C63_AGENTS ?? "10000" },
  requests: { type: "string", default: process.env.OD_C62_REQUESTS ?? "20000" }, rounds: { type: "string", default: "3" },
  churn: { type: "string", default: "100" }, "body-bytes": { type: "string", default: "4096" },
  serial: { type: "boolean", default: false },
  "pause-samples": { type: "string", default: "3" },
  "due-limit": { type: "string" }, "source-db": { type: "string" }, keep: { type: "boolean", default: false },
} });
assert(["all", "C62", "C63"].includes(values.scenario));
const agents = Number(values.agents), requests = Number(values.requests), rounds = Number(values.rounds), churn = Number(values.churn), bodyBytes = Number(values["body-bytes"]);
const pauseSamples = Number(values["pause-samples"]);
assert(Number.isSafeInteger(pauseSamples) && pauseSamples >= 0 && pauseSamples <= 100, "invalid pause-samples");
for (const [name, count, min, max] of [["agents", agents, 1, 100000], ["requests", requests, 1, 200000], ["rounds", rounds, 1, 100], ["churn", churn, 1, 10000], ["body-bytes", bodyBytes, 0, 65536]])
  assert(Number.isSafeInteger(count) && count >= min && count <= max, `invalid ${name}`);
// C62 always makes *all* requests overdue. C63 can also model a busy
// installation where only part of the active population is overdue at once.
const dueLimit = Number(values["due-limit"] ?? Math.max(agents, requests));
assert(Number.isSafeInteger(dueLimit) && dueLimit > 0);
const root = mkdtempSync(join(tmpdir(), "od-s14-watchdog-"));
const now = "2026-11-15T00:00:00.000Z", old = "2026-11-14T00:00:00.000Z";
const clock = { now: () => now, nowMs: () => Date.parse(now) };
const input = () => ({ settings: DEFAULT_SETTINGS, nowMs: clock.nowMs(), activity: new InMemoryActivityTracker() });
const key = i => String(i).padStart(8, "0"), agentId = i => "s14_agent_" + key(i), orderId = i => "s14_order_" + key(i);
const ms = value => Number(value.toFixed(3));
function stats(samples) { const sorted = [...samples].sort((a, b) => a - b); return { count: samples.length,
  p50Ms: ms(sorted[Math.max(0, Math.ceil(sorted.length * .5) - 1)] ?? 0), p95Ms: ms(sorted[Math.max(0, Math.ceil(sorted.length * .95) - 1)] ?? 0), maxMs: ms(sorted.at(-1) ?? 0) }; }
function walBytes(file) { try { return statSync(file + "-wal").size; } catch (error) { if (error.code === "ENOENT") return 0; throw error; } }
async function seed(name, withAgents) {
  const file = join(root, name + ".sqlite");
  if (values["source-db"]) {
    const source = new DatabaseSync(values["source-db"], { readOnly: true });
    try { await backup(source, file); } finally { source.close(); }
  }
  const f = listFixture({ orders: 0, file }), body = "x".repeat(bodyBytes);
  f.db.tx(() => {
    for (let i = 0; i < (withAgents ? agents : rounds); i++) {
      const id = orderId(i), managed = { goalId: id, goalTitle: id, revision: 1,
        scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] };
      f.projector.upsert("workOrders", fx.workOrder({ id, dotId: "dot_" + i % 8, status: "working", description: body, managed }));
      if (withAgents) {
        f.projector.upsert("agents", fx.agent({ id: agentId(i), dotId: "dot_" + i % 8, status: "running", brief: body,
          workOrderId: i % 2 ? id : null, updatedAt: old, runningSince: i < dueLimit ? old : now, lastActivityAt: i < dueLimit ? old : now, currentTurnId: "s14_turn_" + key(i) }));
        f.projector.upsert("agentTurns", fx.agentTurn({ id: "s14_turn_" + key(i), agentId: agentId(i), startedAt: old, report: { status: "partial", summary: "offline report " + i } }));
      }
    }
    for (let i = 0; i < requests; i++) f.projector.upsert("requests", fx.request({ id: "s14_request_" + key(i), dotId: "dot_" + i % 8,
      kind: i % 2 ? "agent_question" : "agent_approval", isBlocking: i % 4 === 1, createdAt: !withAgents || i < dueLimit ? old : now, body,
      agentId: withAgents ? agentId(i % agents) : null }));
  });
  assert.equal(f.db.get("PRAGMA journal_mode").journal_mode, "wal");
  assert.equal(f.db.get("PRAGMA synchronous").synchronous, 2);
  return { ...f, file };
}
function instrument(f) {
  const counts = { agentPages: 0, requestPages: 0, maxPageCandidates: 0, agentBodies: 0, requestBodies: 0 };
  const agentPage = f.store.watchdogAgentPage.bind(f.store), requestPage = f.store.watchdogRequestPage.bind(f.store);
  const agentBody = TABLES.agents.fromRow, requestBody = TABLES.requests.fromRow;
  f.store.watchdogAgentPage = (...args) => { const page = agentPage(...args); counts.agentPages++; counts.maxPageCandidates = Math.max(counts.maxPageCandidates, page.items.length); return page; };
  f.store.watchdogRequestPage = (...args) => { const page = requestPage(...args); counts.requestPages++; counts.maxPageCandidates = Math.max(counts.maxPageCandidates, page.items.length); return page; };
  TABLES.agents.fromRow = row => { counts.agentBodies++; return agentBody(row); };
  TABLES.requests.fromRow = row => { counts.requestBodies++; return requestBody(row); };
  return { counts, restore: () => { f.store.watchdogAgentPage = agentPage; f.store.watchdogRequestPage = requestPage; TABLES.agents.fromRow = agentBody; TABLES.requests.fromRow = requestBody; } };
}
async function measured(work) {
  const started = performance.now(), cpuStart = process.cpuUsage(); let last = started, gap = 0, beats = 0, done = false;
  const heartbeat = (async () => { while (!done) { await yieldToLoop(); const at = performance.now(); gap = Math.max(gap, at - last); last = at; beats++; } })();
  let result;
  try { result = await work(); } finally { done = true; await heartbeat; }
  const cpu = process.cpuUsage(cpuStart), memory = process.memoryUsage();
  return { result, totalMs: ms(performance.now() - started), maxEventLoopGapMs: ms(gap), heartbeats: beats,
    cpuMs: ms((cpu.user + cpu.system) / 1000), rssBytes: memory.rss, heapUsedBytes: memory.heapUsed };
}
async function board(f) { const response = await f.owner.request("/api/v1/work-orders?managed=1&view=board&closed=all&limit=40"); assert.equal(response.status, 200); return response.json(); }
function busFor(f) {
  let serial = 0;
  return new CommandBus({ db: f.db, store: f.store, decide, clock, ids: { newId: kind => "s14_" + kind + "_" + ++serial } });
}
// Track both single commands and the actual prefix consumed by each durable
// transaction. Unconsumed proposals are measured only when submitted again.
// Times shared by members of one transaction must not be added together.
function measuredBusFor(f) {
  let serial = 0, active;
  const queued = [], records = [], tx = f.db.tx.bind(f.db);
  f.db.tx = work => {
    if (f.db.inTransaction || !active) return tx(work);
    const job = active;
    assert(!job.txStartedAt, "unexpected transaction retry during benchmark");
    job.txStartedAt = performance.now();
    try { return tx(() => {
      const out = work();
      job.commitStartedAt = performance.now();
      return out;
    }); }
    finally { job.txFinishedAt = performance.now(); }
  };
  const bus = new CommandBus({ db: f.db, store: f.store, clock,
    ids: { newId: kind => "s14_" + kind + "_" + ++serial },
    decide: (view, command, context) => {
      const record = active.members.get(command.commandId);
      assert(record);
      const started = performance.now();
      try { return decide(view, command, context); }
      finally { record.decideMs = performance.now() - started; }
    },
    onCommitted: info => { active.members.get(info.commandId).publishedAt = performance.now(); },
  });
  for (const method of ["process", "processReminders"]) {
    const run = bus[method].bind(bus);
    bus[method] = (...args) => {
      assert(!active);
      active = queued.shift();
      assert.equal(active.first, (method === "process" ? args[0] : args[0][0]).commandId);
      try { return run(...args); } finally { active = undefined; }
    };
  }
  for (const method of ["submit", "submitReminderPrefix"]) {
    const submit = bus[method].bind(bus);
    bus[method] = input => {
      const commands = method === "submit" ? [input] : input;
      const members = new Map(commands.map(c => [c.commandId, { commandId: c.commandId, type: c.body.type,
        rule: c.body.type === "watchdog.fire" ? c.body.payload.rule : null }]));
      const job = { first: commands[0].commandId, enqueuedAt: performance.now(), members };
      queued.push(job);
      return submit(input).then(result => {
        const settledAt = performance.now(), outcomes = method === "submit" ? [result] : result;
        const { txStartedAt, txFinishedAt, commitStartedAt, enqueuedAt } = job;
        for (const [i, outcome] of outcomes.entries()) {
          assert.equal(commands[i].commandId, outcome.commandId);
          records.push({ ...members.get(outcome.commandId), outcome, settledAt, txStartedAt,
            txFinishedAt, commitStartedAt, enqueuedAt, transactionHead: i === 0 });
        }
        return result;
      });
    };
  }
  return { bus, records, restore: () => { f.db.tx = tx; } };
}
function commandMetrics(records) {
  const counts = { transactions: records.filter(r => r.transactionHead).length, submitted: records.length, accepted: 0, rejected: 0, duplicate: 0, freshAccepted: 0, byType: {}, byRule: {} };
  for (const record of records) {
    assert(record.outcome && record.txStartedAt !== undefined && record.txFinishedAt !== undefined, "unfinished command metric");
    counts[record.outcome.status]++;
    if (record.outcome.duplicate) counts.duplicate++;
    else if (record.outcome.status === "accepted") counts.freshAccepted++;
    counts.byType[record.type] = (counts.byType[record.type] ?? 0) + 1;
    if (record.rule) counts.byRule[record.rule] = (counts.byRule[record.rule] ?? 0) + 1;
  }
  const latency = selected => ({
    queueWait: stats(selected.map(r => r.txStartedAt - r.enqueuedAt)),
    commit: stats(selected.filter(r => r.commitStartedAt !== undefined).map(r => r.txFinishedAt - r.commitStartedAt)),
    transaction: stats(selected.map(r => r.txFinishedAt - r.txStartedAt)),
    decide: stats(selected.filter(r => r.decideMs !== undefined).map(r => r.decideMs)),
    // Includes BEGIN/COMMIT, projection, receipts and event validation. This
    // remainder is not a measurement of fsync alone.
    transactionOutsideDecide: stats(selected.map(r => Math.max(0, r.txFinishedAt - r.txStartedAt - (r.decideMs ?? 0)))),
    publishAndOnCommitted: stats(selected.filter(r => r.publishedAt !== undefined).map(r => r.publishedAt - r.txFinishedAt)),
    receiptWaitAfterTransaction: stats(selected.map(r => r.settledAt - r.txFinishedAt)),
    enqueueToReceipt: stats(selected.map(r => r.settledAt - r.enqueuedAt)),
  });
  return { counts, latency: { all: latency(records), reminders: latency(records.filter(r => r.type === "watchdog.fire")),
    modelPatrol: latency(records.filter(r => r.rule === "model_patrol")),
    ownerControl: latency(records.filter(r => r.type === "work_order.control")) } };
}
async function c62() {
  const f = await seed("C62", false), samples = [];
  try {
    const reference = evaluateWatchdog({ find: f.store.find.bind(f.store), get: f.store.get.bind(f.store), sum: f.store.sum.bind(f.store) }, input());
    const bus = busFor(f);
    for (let round = 0; round < rounds; round++) {
      const counters = instrument(f); let pauseStarted = 0, pauseFinished = 0, pauseOutcome;
      const requestedAt = performance.now();
      const pause = new Promise((resolve, reject) => setImmediate(async () => { try {
        pauseStarted = performance.now();
        pauseOutcome = await bus.submit({ commandId: "s14_C62_pause_" + round, actor: "user", issuedAt: now,
          body: { type: "work_order.control", payload: { workOrderId: orderId(round), revision: 1, action: "pause" } } });
        pauseFinished = performance.now(); resolve();
      } catch (error) { reject(error); } }));
      try {
        const evaluation = await measured(() => evaluateWatchdogAsync(f.store, input()));
        await pause; await bus.idle();
        assert.deepEqual(evaluation.result, reference);
        if (!values["source-db"]) assert.equal(reference.length, requests);
        assert.equal(pauseOutcome.status, "accepted", JSON.stringify(pauseOutcome));
        assert.equal(f.store.get("workOrders", orderId(round)).managed.paused, true);
        assert.equal(counters.counts.requestBodies, 0); assert(counters.counts.maxPageCandidates <= 128);
        const { result, ...timing } = evaluation;
        samples.push({ ...timing, fires: result.length, pauseQueueMs: ms(pauseStarted - requestedAt), pauseCommitMs: ms(pauseFinished - pauseStarted),
          pauseEndToEndMs: ms(pauseFinished - requestedAt), ...counters.counts });
      } finally { counters.restore(); }
    }
    return { scenario: "C62", samples, exactOrderCompared: true, coverage: "All synthetic approvals and blocking/async questions due; real owner pause via CommandBus interleaves with bounded production evaluation. No reminder delivery in this scenario." };
  } finally { f.close(); }
}
async function c63() {
  const f = await seed("C63", true), samples = [];
  let measuredBus;
  try {
    const allow = Array.from({ length: 8 }, (_, i) => "dot_" + i), device = f.pair(allow), bot = f.bot(allow);
    measuredBus = measuredBusFor(f);
    const { bus, records } = measuredBus;
    const persistedPauses = [];
    for (let round = 0; round < rounds; round++) {
      let inFlight = 0, peakInFlight = 0, peakQueue = 0, delivered = 0;
      let tickDone = false, scheduledPauses = 0;
      const pauseResults = [], pausePromises = [], recordStart = records.length;
      const expectedDue = Math.min(agents, dueLimit) + Math.min(requests, dueLimit);
      const pauseStride = Math.max(1, Math.floor(expectedDue / Math.max(1, pauseSamples)));
      function schedulePause() {
        // Even indices are legacy agents with workOrderId=null, so these
        // target orders have no live execution to mutate the load population.
        // Use a different order for every sample; small fixtures may run out.
        const index = (round * pauseSamples + scheduledPauses) * 2;
        if (scheduledPauses >= pauseSamples || index >= agents) return;
        const sample = scheduledPauses++, requestedAt = performance.now();
        const remindersAtRequest = delivered;
        pausePromises.push(new Promise((resolve, reject) => setImmediate(async () => {
          try {
            const callbackAt = performance.now(), before = bus.pending, duringReminders = !tickDone;
            const target = f.store.get("workOrders", orderId(index));
            assert(target?.managed && !target.managed.paused);
            const commandId = "s15_C63_pause_" + round + "_" + sample;
            const enqueuedAt = performance.now();
            const result = await bus.submit({ commandId, actor: "user", issuedAt: now,
              body: { type: "work_order.control", payload: { workOrderId: target.id, revision: target.managed.revision, action: "pause" } } });
            const completedAt = performance.now(), record = records.find(r => r.commandId === commandId);
            assert.equal(result.status, "accepted", JSON.stringify(result));
            assert.equal(f.store.get("workOrders", target.id).managed.paused, true);
            assert(record && record.txStartedAt !== undefined && record.txFinishedAt !== undefined);
            persistedPauses.push({ commandId, workOrderId: target.id });
            pauseResults.push({ sample, commandId, workOrderId: target.id, duringReminders, remindersAtRequest,
              remindersAtCallback: delivered, pendingAhead: before,
              eventLoopWaitMs: ms(callbackAt - requestedAt), callbackPreparationMs: ms(enqueuedAt - callbackAt),
              queueWaitMs: ms(record.txStartedAt - record.enqueuedAt), transactionMs: ms(record.txFinishedAt - record.txStartedAt),
              decideMs: ms(record.decideMs ?? 0), publishAndOnCommittedMs: ms((record.publishedAt ?? record.txFinishedAt) - record.txFinishedAt),
              enqueueToReceiptMs: ms(completedAt - enqueuedAt), endToEndMs: ms(completedAt - requestedAt) });
            resolve();
          } catch (error) { reject(error); }
        })));
      }
      const track = async submit => {
        inFlight++; peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          const pending = submit();
          peakQueue = Math.max(peakQueue, bus.pending);
          if (!delivered) schedulePause();
          const result = await pending;
          const previous = delivered;
          delivered += Array.isArray(result) ? result.length : 1;
          if (Math.floor(delivered / pauseStride) > Math.floor(previous / pauseStride)) schedulePause();
          return result;
        } finally { inFlight--; }
      };
      const dog = new Watchdog({ store: f.store, clock, settings: () => DEFAULT_SETTINGS, activity: new InMemoryActivityTracker(),
        sink: {
          submit: command => track(() => bus.submit(command)),
          submitReminderPrefix: values.serial ? undefined : commands => track(() => bus.submitReminderPrefix(commands)),
        } });
      const readMs = [], writeMs = [], reportMs = [], before = walBytes(f.file);
      const counters = instrument(f);
      try {
        const run = await measured(async () => {
          const ticking = dog.tick(); assert.equal(dog.tick(), ticking);
          void ticking.then(() => { tickDone = true; });
          // Each update commits separately under WAL/FULL. Reader promises run
          // concurrently with real reminder commands and event publication.
          for (let step = 0; step < churn; step++) {
            const index = (round * churn + step) % agents, progress = "s14_progress_" + round + "_" + step;
            const started = performance.now();
            f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.progress',?) WHERE work_order_id=?", progress, orderId(index));
            f.db.run("UPDATE agent_turns SET payload_json=json_set(payload_json,'$.report.summary',?) WHERE turn_id=?", progress, "s14_turn_" + key(index));
            writeMs.push(performance.now() - started);
            const readStarted = performance.now();
            const [owner, mobile, chat] = await Promise.all([board(f), device.snapshot({ offset: 0, query: "", filter: "all" }).then(async response => {
              assert.equal(response.status, 200); return response.json(); }), bot.run("/tasks")]);
            assert(owner.items.length > 0); assert(Array.isArray(mobile.orders)); assert(chat.output.visible());
            readMs.push(performance.now() - readStarted);
            const reportStarted = performance.now();
            // Agent 0 is a legacy agent, so production legacy read visibility permits it.
            const report = await f.owner.request(`/api/v1/agents/${agentId(0)}/turns/s14_turn_${key(0)}/report`);
            assert.equal(report.status, 200); assert.equal(typeof (await report.json()).report.summary, "string");
            reportMs.push(performance.now() - reportStarted);
            peakQueue = Math.max(peakQueue, bus.pending);
            await yieldToLoop();
          }
          await ticking; await Promise.all(pausePromises); await bus.idle();
          assert.equal(f.db.inTransaction, false); assert.equal(f.db.get("PRAGMA synchronous").synchronous, 2);
          assert.equal(peakInFlight, 1);
          if (!round && !values["source-db"]) {
            assert(delivered >= Math.min(agents, dueLimit) + Math.min(requests, dueLimit));
            assert(f.store.get("requests", "s14_request_" + key(0)).reminders > 0);
          }
          if (!round && expectedDue >= 128 && pauseSamples > 0 && agents >= 1) {
            assert(pauseResults.some(sample => sample.duringReminders), "no owner interaction sampled during cold reminder burst");
          }
          return delivered;
        });
        const { result, ...timing } = run;
        samples.push({ round, phase: round === 0 ? "cold-reminders" : "deduplicated-reminders", ...timing, submittedReminders: result, peakWatchdogInFlight: peakInFlight, peakBusPending: peakQueue,
          writes: stats(writeMs), concurrentOwnerConsoleBot: stats(readMs), reportReads: stats(reportMs),
          walBytesBefore: before, walBytesAfter: walBytes(f.file), ...counters.counts,
          interleavedPauses: pauseResults.sort((a, b) => a.sample - b.sample),
          pauseEventLoopWait: stats(pauseResults.map(sample => sample.eventLoopWaitMs)),
          pauseQueueWait: stats(pauseResults.map(sample => sample.queueWaitMs)),
          pauseEndToEnd: stats(pauseResults.map(sample => sample.endToEndMs)),
          commandMetrics: commandMetrics(records.slice(recordStart)) });
      } finally { await dog.stop(); counters.restore(); }
    }
    assert.equal(f.db.get("PRAGMA integrity_check").integrity_check, "ok");
    const readback = new DatabaseSync(f.file, { readOnly: true });
    try {
      const receipt = readback.prepare("SELECT status, result_sequence FROM command_receipts WHERE command_id=?");
      let sequence = 0;
      for (const r of records) {
        assert.equal(r.outcome.status, "accepted");
        const row = receipt.get(r.commandId);
        assert.equal(row?.status, "accepted");
        assert.equal(row.result_sequence, r.outcome.sequence);
        if (!r.outcome.duplicate) {
          assert(row.result_sequence > sequence);
          sequence = row.result_sequence;
        }
      }
      for (const sample of persistedPauses) {
        assert.equal(readback.prepare("SELECT status FROM command_receipts WHERE command_id=?").get(sample.commandId)?.status, "accepted");
        const row = readback.prepare("SELECT payload_json FROM work_orders WHERE work_order_id=?").get(sample.workOrderId);
        assert.equal(JSON.parse(row.payload_json).managed.paused, true);
      }
    } finally { readback.close(); }
    return { scenario: "C63", samples, overdueAgents: Math.min(agents, dueLimit), overdueRequests: Math.min(requests, dueLimit),
      reminderMode: values.serial ? "serial" : "bounded-prefix", verifiedReceipts: records.length,
      interleavedPauseRequestedPerRound: pauseSamples, persistedPauseReadback: persistedPauses.length,
      coverage: "Large active Agent population, due request reminders through real CommandBus and serial queue, individually durable progress/report writes, concurrent owner/private-console/chat and report reads. S15 owner pauses are scheduled by setImmediate while reminders are being submitted; event-loop wait, actual queue wait, durable transaction and receipt wait are separate. Pause targets have no linked execution and are read back through a second SQLite connection. Group members share transaction clocks. Transaction remainder includes other decisions in the same group and is not fsync alone. In-process production handlers; network, native agents and actual external bot delivery excluded. Body counts include legitimate transactional command rechecks." };
  } finally { measuredBus?.restore(); f.close(); }
}
try {
  const results = [];
  for (const [name, run] of [["C62", c62], ["C63", c63]]) if (values.scenario === "all" || values.scenario === name) results.push(await run());
  console.log(JSON.stringify({ node: process.version, agents, requests, rounds, churn, bodyBytes, sourceCopied: !!values["source-db"],
    durability: { journalMode: "wal", synchronous: "FULL" }, keptRoot: values.keep ? root : null, results }));
} finally { if (!values.keep) rmSync(root, { recursive: true, force: true }); }
