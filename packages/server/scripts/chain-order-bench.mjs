// SPDX-License-Identifier: GPL-3.0-or-later
// Run from an integrated checkout: node --expose-gc packages/server/scripts/chain-order-bench.mjs
// Production-only workload: use the identical script in both source checkouts.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { hash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CommandBody } from "@opendots/contracts";
import { decide, dependenciesReady, managedBinding } from "@opendots/core";
import { CommandBus } from "../src/bus/command-bus.ts";
import { listFixture } from "../src/store/list-testing.ts";
import { fx } from "../src/store/fixtures.ts";
import { TABLES } from "../src/store/tables.ts";
import * as scopes from "../src/console/resources.ts";

const { values } = parseArgs({ options: {
  scenario: { type: "string", default: "inputs" },
  "overlap-pauses": { type: "string", default: "0" },
  orders: { type: "string", default: "1024" },
  rounds: { type: "string", default: "3" },
  "body-bytes": { type: "string", default: "4096" },
} });
const scenario = values.scenario;
const overlap = Number(values["overlap-pauses"]);
const orders = Number(values.orders), rounds = Number(values.rounds), bodyBytes = Number(values["body-bytes"]);
assert(["dependencies", "inputs", "dense"].includes(scenario), "--scenario must be dependencies, inputs or dense");
assert(Number.isSafeInteger(orders) && orders >= 16 && orders <= 100000 && orders % 16 === 0,
  "--orders must be a multiple of 16 in [16, 100000]");
assert(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 100, "--rounds must be in [1, 100]");
assert(Number.isSafeInteger(bodyBytes) && bodyBytes >= 0 && bodyBytes <= 65536, "--body-bytes must be in [0, 65536]");

const now = "2026-11-15T00:00:00.000Z";
const allowed = Array.from({ length: 8 }, (_, i) => "dot_" + i);
const digest = text => hash("sha256", text, "hex");
const ms = n => Number(n.toFixed(3));
const key = (collection, id) => collection + ":" + id;
const root = mkdtempSync(join(tmpdir(), "od-chain-bench-"));
let pressure;
const originalParse = TABLES.workOrders.fromRow;
let parsed = 0;

function base(file = ":memory:") {
  const f = listFixture({ orders: 0, bodyBytes: 0, file });
  const project = fx.project({ id: "chain_project", rootPath: "/offline/chain" });
  const workspace = fx.workspace({ id: "chain_workspace", projectId: project.id,
    path: project.rootPath, machineId: null, workOrderId: null });
  const resources = new Map([[key("projects", project.id), project], [key("workspaces", workspace.id), workspace]]);
  f.db.tx(() => {
    f.projector.upsert("projects", project);
    f.projector.upsert("workspaces", workspace);
    // Read the eight fixture Dots once; group generation never queries work_orders.
    for (const dot of f.store.find("dots", {})) {
      const updated = { ...dot, projectIds: [project.id] };
      f.projector.upsert("dots", updated);
      resources.set(key("dots", dot.id), updated);
    }
  });
  return { ...f, resources, project, workspace };
}

function group(f, number, count = 16, shape = scenario, tailWorking = true) {
  const prefix = "chain_" + String(number).padStart(6, "0");
  const ids = Array.from({ length: count }, (_, i) => prefix + "_" + String(i).padStart(2, "0"));
  const dotId = allowed[number % allowed.length];
  const dot = f.resources.get(key("dots", dotId));
  const rows = new Map(f.resources);
  const view = { get: (collection, id) => rows.get(key(collection, id)) ?? null };
  const work = [], agents = [], turns = [], checks = [], bindings = [];
  const scope = { kind: "project", projectId: f.project.id, workspaceId: f.workspace.id };
  let dependencyEdges = 0, inputEdges = 0;
  const body = "x".repeat(bodyBytes);
  for (let i = 0; i < count; i++) {
    const parents = i === 0 ? [] : shape === "dense" ? ids.slice(0, i) : [ids[i - 1]];
    const shared = shape === "dependencies" ? [] : parents;
    const revision = 1 + shared.length;
    const id = ids[i], completed = !tailWorking || i !== count - 1;
    const agentId = "agent_" + id, turnId = "turn_" + id, checkRunId = "check_" + id;
    // All read-only Agents observe the same unchanged workspace HEAD/tree.
    // Distinct writer commits in one shared workspace would revoke earlier proofs.
    const head = digest("head:offline-chain").slice(0, 40), tree = digest("tree:offline-chain").slice(0, 40);
    const criterion = { id: "r" + revision + "-c1", title: "Verify delivery", status: completed ? "passed" : "pending",
      ...(completed ? { source: "check", reviewedAt: now, evidence: "Offline verified delivery", turnId,
        checkRunId, proofHead: head, checkTree: tree } : {}) };
    if (completed) {
      const agent = fx.agent({ id: agentId, dotId, workOrderId: id, workspaceId: f.workspace.id,
        machineId: null, status: "completed", startCommit: head, currentTurnId: null, turnCount: 1,
        sessionLoaded: true, preset: "read_only" });
      const turn = fx.agentTurn({ id: turnId, agentId, dotId, workOrderId: id, ordinal: 0,
        status: "completed", completedAt: now, report: { status: "done", summary: "Offline completed delivery" },
        checkpointCommit: null, checkpointUnchangedHead: head, checkRunId,
        spend: { seq: 1, requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
          cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "offline", costUsd: 0,
          source: "unmetered", priceRef: "offline", complete: true } });
      const check = fx.checkRun({ id: checkRunId, agentId, turnId, workspaceId: f.workspace.id,
        status: "passed", completedAt: now, headCommit: head, tree,
        results: [{ commandConfigId: null, name: "offline", commandLine: "offline fixture",
          status: "passed", exitCode: 0, durationMs: 0, outputTail: "", outputFile: null }] });
      for (const [collection, row] of [["agents", agent], ["agentTurns", turn], ["checkRuns", check]])
        rows.set(key(collection, row.id), row);
      agents.push(agent); turns.push(turn); checks.push(check);
    }
    let order = fx.workOrder({ id, dotId, title: shape + " group " + number + " item " + i,
      description: body, acceptanceCriteria: body, status: completed ? "completed" : "working",
      createdAt: now, updatedAt: new Date(Date.parse(now) + (i % 3) * 1000).toISOString(),
      closedAt: completed ? now : null,
      managed: { goalId: "goal:" + prefix, goalTitle: "Offline chain " + number, members: ids,
        revision, scope, criteria: [criterion], dependsOn: parents, paused: false, history: [], inputs: [],
        ...(completed ? { agentId, artifactAgentId: agentId } : {}) } });
    rows.set(key("workOrders", id), order);
    // Session/scope credentials depend on the current local order and resources,
    // not on its inputs. Ask production code before attaching the references.
    // This is a bounded in-memory read, rather than a repeated database scan.
    const local = managedBinding(view, dot, { workOrderId: id, revision }, digest);
    assert(local, "local binding failed during fixture construction: " + id);
    bindings.push(local);
    const inputs = shared.map(sourceId => {
      const source = rows.get(key("workOrders", sourceId));
      const proof = source.managed.criteria[0];
      const sourceBinding = bindings[ids.indexOf(sourceId)];
      return { workOrderId: sourceId, revision: source.managed.revision, criterionId: proof.id,
        summary: "Explicitly confirmed offline delivery", sharedAt: now,
        scopeId: local.scopeId, generation: local.generation, sourceSessionId: sourceBinding.sessionId,
        turnId: proof.turnId, checkRunId: proof.checkRunId, checkpointCommit: proof.checkpointCommit,
        proofHead: proof.proofHead, checkTree: proof.checkTree };
    });
    order = { ...order, managed: { ...order.managed, inputs,
      ...(completed ? { accepted: { dotId, scopeId: local.scopeId, generation: local.generation,
        revision, at: now, via: "review", dependencies: parents.map(sourceId => {
          const source = rows.get(key("workOrders", sourceId));
          return { workOrderId: sourceId, revision: source.managed.revision,
            criterionIds: source.managed.criteria.map(c => c.id) };
        }) } } : {}) } };
    rows.set(key("workOrders", id), order);
    work.push(order);
    dependencyEdges += parents.length; inputEdges += inputs.length;
  }
  const tail = work.at(-1);
  // Validate once per group, not once per input or by scanning previous groups.
  if (count <= 16) {
    assert(managedBinding(view, dot, { workOrderId: tail.id, revision: tail.managed.revision }, digest));
    assert(dependenciesReady(view, tail.managed));
  }
  return { work, agents, turns, checks, bindings, view, dot, dependencyEdges, inputEdges };
}

function persist(f, g) {
  for (const [collection, rows] of [["workOrders", g.work], ["agents", g.agents], ["agentTurns", g.turns], ["checkRuns", g.checks]])
    for (const row of rows) f.projector.upsert(collection, row);
}

const newest = (a, b) => a.updatedAt === b.updatedAt ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  : a.updatedAt < b.updatedAt ? 1 : -1;

async function snapshot(device) {
  const response = await device.snapshot();
  assert.equal(response.status, 200);
  return JSON.parse(await response.text());
}

function assertRows(value, expectedIds, readiness = () => true) {
  assert.deepEqual(value.orders.map(w => w.id), expectedIds);
  for (const row of value.orders) {
    assert.equal(row.ready, readiness(row.id), "unexpected readiness: " + row.id);
    assert.equal(row.spent, 0, "unexpected spend: " + row.id);
    assert.equal(row.costPending, false, "unexpected pending cost: " + row.id);
  }
}

async function rejectionChecks() {
  const f = base();
  try {
    const g = group(f, 0);
    f.db.tx(() => persist(f, g));
    const device = f.pair(allowed), expected = g.work.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })).sort(newest);
    const allIds = expected.map(w => w.id), source = g.work[0], tail = g.work.at(-1);
    const shared = scenario !== "dependencies";
    const oldAll = (await f.bot(allowed).run("/tasks")).output;
    const oldTail = (await f.bot(allowed).run("/tasks " + tail.title)).output;
    assert(oldAll.visible()); assert(oldTail.visible());
    // A cleared deep source remains visible itself. Only shared-input consumers
    // disappear; dependency-only consumers remain readable with ready=false.
    f.projector.upsert("workOrders", { ...source, managed: { ...source.managed,
      criteria: source.managed.criteria.map(c => ({ ...c, evidenceClearedAt: now })) } });
    assert.equal(oldAll.visible(), false, "changed page-external source must invalidate the old full-list card");
    assert.equal(oldTail.visible(), !shared, "binding visibility must remain distinct from dependency readiness");
    const cleared = await snapshot(device);
    assertRows(cleared, shared ? [source.id] : allIds, () => false);
    assert.equal(dependenciesReady(f.store, tail.managed), false);
    assert.equal(!!managedBinding(f.store, g.dot, { workOrderId: tail.id, revision: tail.managed.revision }), !shared);
    assert(managedBinding(f.store, g.dot, { workOrderId: source.id, revision: source.managed.revision }),
      "the cleared source itself must remain readable for audit");
    f.projector.upsert("workOrders", source);
    assertRows(await snapshot(device), allIds);

    const proofChecks = [];
    // Neither mutation changes a work-order revision or its criterion metadata.
    // An implementation must actually reread the source execution evidence.
    for (const [name, collection, original, changed] of [
      ["turn-finish-lost", "agentTurns", g.turns[0], { ...g.turns[0], finishLost: true }],
      ["check-failed", "checkRuns", g.checks[0], { ...g.checks[0], status: "failed",
        results: g.checks[0].results.map(r => ({ ...r, status: "failed", exitCode: 1 })) }],
    ]) {
      const card = (await f.bot(allowed).run("/tasks " + tail.title)).output;
      assert(card.visible());
      f.projector.upsert(collection, changed);
      assert.equal(card.visible(), !shared, name + " must invalidate every shared-input descendant");
      const value = await snapshot(device);
      assertRows(value, shared ? [source.id] : allIds);
      assert.equal(dependenciesReady(f.store, tail.managed), true,
        "dependency readiness must not silently acquire execution-proof semantics");
      if (name === "turn-finish-lost") assert.equal(value.orders.find(w => w.id === source.id).needsCheck, true);
      f.projector.upsert(collection, original);
      assertRows(await snapshot(device), allIds);
      proofChecks.push(name);
    }

    // Corrupt-storage boundary fixture only: public creation/extension cannot
    // produce 17 live members. Every credential is otherwise current.
    const over = group(f, 900000, 17, "inputs", false);
    const within = over.work[15], excessive = over.work[16];
    assert(managedBinding(over.view, over.dot, { workOrderId: within.id, revision: within.managed.revision }));
    assert(dependenciesReady(over.view, excessive.managed));
    assert.equal(managedBinding(over.view, over.dot,
      { workOrderId: excessive.id, revision: excessive.managed.revision }), null,
    "17 distinct input-reachable orders including the root must be refused");
    if (scopes.listBinding) assert.equal(scopes.listBinding(over.view, over.dot,
      { workOrderId: excessive.id, revision: excessive.managed.revision }), null);
    f.db.tx(() => persist(f, over));
    const boundedIds = [...g.work, ...over.work.slice(0, 16)].sort(newest).map(w => w.id);
    assertRows(await snapshot(device), boundedIds);
    const refused = await f.bot(allowed).run("/tasks " + excessive.title);
    assert.equal(refused.output.card.buttons.length, 0,
      "production task selection must omit the invalid 17-node consumer");
    return { fixtureOrders: 16, deepEvidenceCleared: true, oldFullListRefused: true,
      dependencyOnlyTailRemainsReadable: !shared, sharedInputTailRefused: shared,
      sourceRemainsVisible: true, falseReadyAfterClear: true, proofChecks,
      sixteenReachableAccepted: true, seventeenReachableRefused: true,
      invalidConsumerExcludedFromSnapshotAndTaskSelection: true };
  } finally { f.close(); }
}

async function publicBounds() {
  const f = listFixture({ orders: 0, bodyBytes: 0 });
  try {
    f.projector.upsert("dots", fx.dot({ id: "chain_chief", name: "Offline chief", role: "chief",
      projectIds: [], currentSessionId: null }));
    const item = { dotId: "dot_0", title: "Delivery", description: "Offline delivery", criteria: ["Verify"],
      scope: { kind: "materials" } };
    const origin = { dotId: "dot_0", sessionId: null };
    assert.equal(CommandBody.safeParse({ type: "goal.create", payload: { title: "Over limit",
      origin, items: Array.from({ length: 17 }, () => ({ ...item })) } }).success, false);
    let serial = 0;
    const clock = { now: () => now, nowMs: () => Date.parse(now) };
    const bus = new CommandBus({ db: f.db, store: f.store, clock, decide,
      ids: { newId: kind => "chain_bound_" + kind + "_" + ++serial } });
    const submit = body => bus.submit({ commandId: "chain-bound-command-" + ++serial,
      actor: "user", issuedAt: now, body: CommandBody.parse(body) });
    const created = await submit({ type: "goal.create", payload: { title: "At limit", origin,
      items: Array.from({ length: 16 }, () => ({ ...item })) } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const { goalId, workOrderIds } = created.result;
    const revisions = workOrderIds.map(workOrderId => ({ workOrderId, revision: 1 }));
    const extended = await submit({ type: "goal.extend", payload: { goalId, revisions, conversation: origin,
      consent: { chiefId: "chain_chief", generation: 1, confirmed: true }, ownerGeneration: 1,
      item, dependsOn: [] } });
    assert.equal(extended.status, "rejected", JSON.stringify(extended));
    assert.equal(extended.code, "conflict");
    assert.match(JSON.stringify(extended), /16/, "extension must fail at the member limit");
    assert.equal(f.store.count("workOrders", {}), 16);
    const cyclic = await submit({ type: "goal.create", payload: { title: "Cycle", origin,
      items: [{ ...item, dependsOn: [1] }, { ...item, dependsOn: [0] }] } });
    assert.equal(cyclic.status, "rejected", JSON.stringify(cyclic));
    assert.equal(cyclic.code, "bad_request");
    assert.equal(f.store.count("workOrders", {}), 16);
    return { createSixteenAccepted: true, createSeventeenSchemaRefused: true,
      extendSeventeenthRefused: true, createCycleRefused: true, refusedCommandsAddedNoOrders: true };
  } finally { f.close(); }
}

try {
  const setupStart = performance.now();
  pressure = base(join(root, "chain.sqlite"));
  const expected = [];
  let dependencyEdges = 0, inputEdges = 0, proofSources = 0;
  console.error("setup", scenario, orders, "orders /", orders / 16, "goals");
  pressure.db.tx(() => {
    for (let i = 0; i < orders / 16; i++) {
      const g = group(pressure, i);
      persist(pressure, g);
      expected.push(...g.work.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })));
      dependencyEdges += g.dependencyEdges; inputEdges += g.inputEdges; proofSources += g.agents.length;
      if (i === 0 || (i + 1) % 64 === 0 || i + 1 === orders / 16)
        console.error("generated", (i + 1) * 16, "/", orders);
    }
  });
  expected.sort(newest);
  const expectedIds = expected.map(w => w.id), device = pressure.pair(allowed);
  const setupMs = ms(performance.now() - setupStart);
  TABLES.workOrders.fromRow = row => { parsed++; return originalParse(row); };
  const samples = [];
  async function sample(warmup, round) {
    global.gc?.();
    const heapBefore = process.memoryUsage().heapUsed;
    const stages = {};
    async function measure(name, run) {
      const before = parsed, start = performance.now();
      const result = await run();
      stages[name] = { ms: ms(performance.now() - start), parsedWorkOrders: parsed - before };
      return result;
    }
    const response = await measure("consoleSnapshot", () => device.snapshot());
    assert.equal(response.status, 200);
    const text = await measure("consoleDecode", () => response.text());
    const value = await measure("consoleParse", () => JSON.parse(text));
    assertRows(value, expectedIds);
    const first = await measure("consoleFirstPage", async () =>
      (await device.snapshot({ offset: 0, query: "", filter: "all" })).json());
    assert.deepEqual(first.orders, value.orders.slice(0, 40));
    assert.equal(first.page.more, expectedIds.length > 40);
    const bot = pressure.bot(allowed);
    const { output } = await measure("botTasks", () => bot.run("/tasks"));
    assert.deepEqual(output.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1)),
      expected.slice(0, 4).map(w => w.title));
    assert.equal(await measure("botVisibleBeforeSend", () => output.visible()), true);
    assert.equal(await measure("botVisibleAfterSend", () => output.visible()), true);
    const card = await measure("botEncode", () => JSON.stringify(output.card));
    const result = { round, stages, consoleBytes: Buffer.byteLength(text), botCardBytes: Buffer.byteLength(card),
      heapDelta: process.memoryUsage().heapUsed - heapBefore };
    console.error(warmup ? "warmup" : "sample", round, JSON.stringify(Object.fromEntries(
      Object.entries(stages).map(([name, row]) => [name, row.ms]))));
    if (!warmup) samples.push(result);
  }
  let interruptions;
  if (overlap) {
    assert(Number.isSafeInteger(overlap) && overlap > 0 && overlap + 1 <= orders / 16);
    interruptions = await duringFilter(pressure, device);
  } else await sample(true, 0);
  for (let round = 1; round <= rounds && !overlap; round++) await sample(false, round);
  TABLES.workOrders.fromRow = originalParse;
  console.error("checking deep-source evidence and 16/17-node rejection boundaries");
  const rejection = await rejectionChecks();
  console.error("checking public create/extend limits and cycle rejection");
  const bounds = await publicBounds();
  const timings = Object.fromEntries(Object.keys(samples[0]?.stages ?? {}).map(name => {
    const sorted = samples.map(row => row.stages[name].ms).sort((a, b) => a - b);
    return [name, { medianMs: sorted[Math.floor(sorted.length / 2)], p90Ms: sorted[Math.ceil(sorted.length * .9) - 1],
      maxMs: sorted.at(-1) }];
  }));
  console.log(JSON.stringify({ node: process.version, scenario, orders, goals: orders / 16, liveMembersPerGoal: 16,
    activeTailOrders: orders / 16, dependencyEdges, sharedInputEdges: inputEdges, proofSources,
    bodyBytesPerField: bodyBytes, bodyFields: 2, rounds, setupMs, gc: !!global.gc,
    journalMode: pressure.db.get("PRAGMA journal_mode"), synchronous: pressure.db.get("PRAGMA synchronous"),
    timings, samples, interruptions, assertions: { rejection, publicBounds: bounds },
    coverage: overlap ? "Interleaved owner pause, durable receipt and independent readback during private recovery search. No running process." : "Same production Access.snapshot route and Conversation /tasks, then two independent visible() passes. Multiple 16-member goals; first 15 orders completed with Agent/turn/check proofs, final order working. Dependencies: chain without shared inputs. Inputs: shared-input chain. Dense: each node depends on and shares every prior node. All eight Dots authorized.",
    limitations: "Synthetic projected final snapshots, not command-by-command creation/share/execution replay; revision counts and current input/proof credentials are valid but old revision histories are omitted. No process histories, goal-budget reservations, live worker, network, transport, browser paint or model. Setup uses bounded per-goal Maps and is excluded from timed reads. Rejection assertions use a separate 16-order fixture after timing. The 17-node graph represents corrupt storage, while public create/extend bounds are tested separately. Heap delta is not peak RSS. SQL/cache and normal startup differences between checkouts remain part of the measured production implementation. Run this same script in each checkout; no emulated baseline or machine-independent latency threshold." }, null, 2));
} finally {
  TABLES.workOrders.fromRow = originalParse;
  pressure?.close();
  rmSync(root, { recursive: true, force: true });
}

// Keep every production scope and evidence check enabled. Schedule the first
// pause before the scan starts, so the initial synchronous work is counted too.
async function duringFilter(f, device) {
  let serial = 0, index = 0;
  const bus = new CommandBus({ db: f.db, store: f.store, decide, clock: { now: () => now, nowMs: () => Date.parse(now) },
    ids: { newId: kind => "s6_" + kind + "_" + ++serial } });
  assert.equal(f.db.get("PRAGMA journal_mode").journal_mode, "wal");
  assert.equal(f.db.get("PRAGMA synchronous").synchronous, 2);
  const samples = [];
  async function pause() {
    const id = "chain_" + String(index++).padStart(6, "0") + "_15";
    const commandId = "s6-pause-" + id;
    const scheduled = performance.now();
    await nextTurn();
    const received = performance.now();
    const w = f.store.get("workOrders", id);
    const receipt = await bus.submit({ commandId, actor: "user", issuedAt: now,
      body: { type: "work_order.control", payload: { workOrderId: id, revision: w.managed.revision, action: "pause" } } });
    const accepted = performance.now();
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
    assert.equal(f.store.receipt(commandId).status, "accepted");
    return { id, commandId, delayMs: ms(received - scheduled), handlerMs: ms(accepted - received), totalMs: ms(accepted - scheduled) };
  }
  await pause(); // warm up the write path, excluding it from measured interactions
  const check = () => device.snapshot({ offset: 0, query: "", filter: "check" });
  assert.equal((await check()).status, 200);
  for (let i = 0; i < rounds; i++) {
    const count = Math.floor((i + 1) * overlap / rounds) - Math.floor(i * overlap / rounds);
    const start = performance.now();
    let finished = false;
    const controls = [];
    const submitting = (async () => {
      for (let n = 0; n < count; n++) {
        const result = await pause();
        controls.push({ ...result, beforeFinish: !finished });
      }
    })();
    const response = await check();
    assert.equal(response.status, 200);
    const { orders: selected } = await response.json();
    const queryMs = ms(performance.now() - start);
    finished = true;
    await submitting;
    assert(controls.every(row => row.beforeFinish), "increase rounds to cover all pauses during active scans");
    samples.push({ queryMs, returned: selected.length, controls });
    console.error("concurrent filter", i, queryMs, controls.length);
  }
  await bus.idle();
  const reader = new DatabaseSync(join(root, "chain.sqlite"), { readOnly: true });
  try {
    const stored = reader.prepare("SELECT status FROM command_receipts WHERE command_id=?");
    const state = reader.prepare("SELECT payload_json FROM work_orders WHERE work_order_id=?");
    for (const { controls } of samples) for (const row of controls) {
      assert.equal(stored.get(row.commandId).status, "accepted");
      assert.equal(JSON.parse(state.get(row.id).payload_json).managed.paused, true);
    }
  } finally { reader.close(); }
  return { verified: index - 1, samples };
}
