// SPDX-License-Identifier: GPL-3.0-or-later
// Copy this SAME file into each checkout, then run at that checkout's repo root:
// node --expose-gc packages/server/scripts/active-order-bench.mjs --scenario queue --orders 10000
// Offline read-model stress only: no App, executor, socket, model or OS process starts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { goalCost, managedBinding } from "@opendots/core";
import { listFixture } from "../src/store/list-testing.ts";
import { fx } from "../src/store/fixtures.ts";
import { restrictedApp } from "../src/console/gateway.ts";
import { resources } from "../src/console/resources.ts";

const { values } = parseArgs({ options: {
  scenario: { type: "string", default: "queue" },
  orders: { type: "string", default: "10000" },
  rounds: { type: "string", default: "7" },
  "body-bytes": { type: "string", default: "4096" },
} });
const scenario = values.scenario;
const orders = Number(values.orders), rounds = Number(values.rounds), bodyBytes = Number(values["body-bytes"]);
assert(["queue", "active", "budget"].includes(scenario), "--scenario must be queue|active|budget");
assert(Number.isSafeInteger(orders) && orders >= 16 && orders <= 100000 && orders % 16 === 0,
  "--orders must be a multiple of 16 in [16,100000]");
assert(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 100, "--rounds must be in [1,100]");
assert(Number.isSafeInteger(bodyBytes) && bodyBytes >= 0 && bodyBytes <= 12000,
  "--body-bytes must be in [0,12000] (goal description limit)");

const now = "2026-11-15T00:00:00.000Z", groups = orders / 16;
const root = mkdtempSync(join(tmpdir(), "od-active-bench-"));
const origin = "https://list.test:9443";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ms = n => Number(n.toFixed(3));
const idAt = i => "wo_" + String(i).padStart(6, "0");
const agentAt = i => "ag_" + String(i).padStart(6, "0");
const titleAt = i => "Active " + String(i).padStart(6, "0");
const dotAt = i => "dot_" + (i % 8);
const goalAt = i => "goal_" + Math.floor(i / 16);
const updatedAt = i => new Date(Date.parse(now) + i % 3 * 1000).toISOString();
const scope = { kind: "project", projectId: "prj_offline", workspaceId: "ws_offline" };
const scopeId = digest(["project", scope.projectId, null, undefined, undefined]);
const expected = new Map();
const samples = [];
let f;

// An independent, integer-valued oracle. Values are eighths of a dollar until rendering.
// budget groups: candidate(0), spent .25(1), queued reserve .5(2), running .125/reserve .5(3),
// revised candidate whose own .25 cap is exhausted(4), eleven completed no-cost items.
// Ledger: spent .625 + remaining reservations .875 = 1.5. Even groups have a $2 goal cap;
// odd groups have a $1.5 cap. Every size includes at least one allowed and one denied candidate.
function specification(i) {
  const slot = i % 16, group = Math.floor(i / 16);
  if (scenario !== "budget") {
    const running = scenario === "active" || i < 6;
    return { status: "working", agent: running ? "running" : "queued", spent: running ? 1 : 0,
      reserve: 0, candidate: false, dispatch: false, revision: 1, cap: 1, goalCap: undefined };
  }
  const candidate = slot === 0 || slot === 4;
  const agent = slot === 1 ? "archived" : slot === 2 ? "queued" : slot === 3 ? "running" : null;
  return { status: candidate || slot === 2 || slot === 3 ? "working" : "completed", agent,
    spent: slot === 1 || slot === 4 ? 2 : slot === 3 ? 1 : 0,
    reserve: slot === 2 || slot === 3 ? .5 : 0, candidate,
    dispatch: slot === 0 && group % 2 === 0, revision: slot === 4 ? 2 : 1,
    cap: slot === 4 ? .25 : 1, goalCap: group % 2 === 0 ? 2 : 1.5 };
}

function spend(eighths, complete) {
  return { seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
    cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "offline", costUsd: eighths / 8,
    source: "token_estimate", priceRef: "offline", complete };
}

function seed() {
  // Zero orders avoids building and replacing the existing completed/materials fixture.
  f = listFixture({ orders: 0, bodyBytes: 0, file: join(root, "active.sqlite") });
  const body = "x".repeat(bodyBytes);
  const maxConcurrentAgents = scenario === "queue" ? 6 : scenario === "active" ? orders : Math.max(6, groups);
  f.db.tx(() => {
    f.db.run("INSERT OR REPLACE INTO settings(key,value_json,updated_at) VALUES(?,?,?)",
      "maxConcurrentAgents", JSON.stringify(maxConcurrentAgents), now);
    f.projector.upsert("projects", fx.project({ id: scope.projectId, name: "Offline project",
      rootPath: "/offline/never-opened", isGitRepo: false, machineId: null }));
    f.projector.upsert("workspaces", fx.workspace({ id: scope.workspaceId, projectId: scope.projectId,
      path: "/offline/never-opened", machineId: null }));
    for (let d = 0; d < 8; d++) f.projector.upsert("dots", fx.dot({ id: "dot_" + d,
      name: "离线负责人 " + d, projectIds: [scope.projectId], currentSessionId: null,
      contextGeneration: 1, permissionCeiling: "read_only" }));
    // Precompute each bounded member vector once; no scans of the growing store while seeding.
    for (let group = 0; group < groups; group++) {
      const members = Array.from({ length: 16 }, (_, slot) => idAt(group * 16 + slot));
      for (let slot = 0; slot < 16; slot++) {
        const i = group * 16 + slot, id = idAt(i), dotId = dotAt(i), spec = specification(i);
        expected.set(id, { ...spec, id, title: titleAt(i), updatedAt: updatedAt(i) });
        const criteria = [{ id: "criterion_1", title: "Offline acceptance", status: spec.status === "completed" ? "passed" : "pending",
          ...(spec.status === "completed" ? { source: "owner", evidence: "Offline fixture", reviewedAt: now } : {}) }];
        const sessionId = "managed:" + digest([dotId, 1, goalAt(i), id, spec.revision, scopeId, scope.workspaceId]);
        const accepted = { dotId, revision: spec.revision, generation: 1, scopeId, at: now, via: "dispatch", dependencies: [] };
        const managed = { goalId: goalAt(i), goalTitle: "Offline goal " + group, members, revision: spec.revision,
          scope, criteria, dependsOn: [], paused: false, history: [],
          ...(spec.goalCap === undefined ? {} : { goalBudgetUsd: spec.goalCap }),
          ...(spec.agent ? { agentId: agentAt(i), accepted, executionSessionId: sessionId } : {}),
          ...(scenario === "budget" && slot === 4 ? { history: [{ revision: 1, description: "Prior offline revision",
            criteria: [{ id: "old_criterion", title: "Prior work", status: "pending" }], agentId: agentAt(i), changedAt: now }] } : {}),
        };
        f.projector.upsert("workOrders", fx.workOrder({ id, dotId, title: titleAt(i), description: body,
          acceptanceCriteria: "Offline acceptance", status: spec.status, createdAt: now, updatedAt: updatedAt(i),
          budget: { costUsd: spec.cap, warned: false, reached: false }, managed }));
        const historyOnly = scenario === "budget" && slot === 4;
        if (spec.agent || historyOnly) {
          const running = spec.agent === "running", queued = spec.agent === "queued";
          f.projector.upsert("agents", fx.agent({ id: agentAt(i), dotId, workOrderId: id,
            workspaceId: scope.workspaceId, machineId: null, executionKind: "workspace", runtimeId: "rt:codex",
            accountId: "acc:codex:default", preset: "read_only", network: false, effectiveNetwork: false,
            status: spec.agent ?? "archived", generation: 1, sessionLoaded: running,
            nativeThreadId: queued ? null : "offline-thread-" + i, currentTurnId: running ? "agt_" + i : null,
            turnCount: queued ? 0 : 1, briefSent: !queued, queuedAt: queued ? now : null,
            queuedReason: queued && scenario === "queue" ? "concurrency" : null,
            pendingIntent: queued ? "start" : null, managedReserveUsd: spec.reserve || undefined }));
          if (!queued) f.projector.upsert("agentTurns", fx.agentTurn({ id: "agt_" + i, agentId: agentAt(i), dotId,
            workOrderId: id, ordinal: 0, status: running ? "running" : "completed", startedAt: now,
            completedAt: running ? null : now, endKind: running ? null : "normal",
            report: running ? null : { status: "done", summary: "Offline fixture report" },
            spend: spend(spec.spent, !running) }));
          if (running) f.projector.upsert("processes", fx.process({ id: "prc_" + i, ownerId: agentAt(i),
            agentId: agentAt(i), generation: 1, pid: 100000 + i, startedAtOs: "offline-" + i,
            commandLine: "OFFLINE RECORD ONLY", container: "offline-record-" + i, machineId: null }));
        }
        f.db.run("INSERT INTO console_audit(instance,device,label,operation,at,target,outcome,command,machine) VALUES('offline','offline-device','Offline bench','create',1,?,'accepted','','local')", id);
      }
      if ((group + 1) % 64 === 0 || group + 1 === groups)
        console.error("seed", (group + 1) * 16, "/", orders);
    }
  });
  assert.equal(f.store.settings().maxConcurrentAgents, maxConcurrentAgents);
  return maxConcurrentAgents;
}

function pair() {
  const joined = f.access.join(f.access.issue(), "Offline benchmark");
  const info = f.access.info(origin), pending = info.candidates[0];
  assert(pending);
  // Select exactly the eight project targets. Materials targets remain unauthorized.
  const targets = resources(f.store, now).filter(t => t.scope.kind === "project" && t.scope.projectId === scope.projectId &&
    t.scope.workspaceId === scope.workspaceId);
  assert.equal(targets.length, 8, "must authorize exactly eight project targets");
  assert(targets.every(target => info.targets.some(item => item.id === target.id)));
  f.access.approve({ action: "approve", id: pending.id, check: joined.check,
    permissions: scenario === "budget" ? ["request"] : [], targets: targets.map(t => t.id), hours: 1, maxUsd: 1 });
  const token = f.access.claim(joined.secret);
  assert(token);
  const app = restrictedApp(origin, f.access);
  return page => app.request(origin + (page ? "/orders" : "/snapshot"), { method: "POST", headers: {
    host: new URL(origin).host, origin, "x-od-console": "1", "content-type": "application/json",
    cookie: "__Host-od-console=" + token,
  }, body: JSON.stringify(page ?? {}) });
}

function assertRows(value, ordered) {
  assert.equal(value.permissions.includes("request"), scenario === "budget");
  assert.deepEqual(value.orders.map(row => row.id), ordered.map(row => row.id));
  for (const row of value.orders) {
    const e = expected.get(row.id);
    assert.deepEqual({ title: row.title, status: row.status, revision: row.revision, agent: row.agent,
      spent: row.spent, budget: row.budget, closed: row.closed, ready: row.ready, paused: row.paused,
      blocked: row.blocked, accepted: row.accepted, needsCheck: row.needsCheck,
      recoveryPending: row.recoveryPending, costPending: row.costPending, reviewPending: row.reviewPending,
      canDispatch: row.canDispatch, reserve: row.reserve, strict: row.strict, onController: row.onController },
    { title: e.title, status: e.status, revision: e.revision, agent: e.agent,
      spent: e.spent / 8, budget: e.cap, closed: e.status === "completed", ready: true, paused: false,
      blocked: false, accepted: !!e.agent, needsCheck: false, recoveryPending: false, costPending: false,
      reviewPending: e.agent === "running" || e.agent === "queued", canDispatch: e.dispatch,
      reserve: scenario === "budget", strict: false, onController: false }, row.id);
  }
  const allowed = value.orders.filter(row => row.canDispatch).length;
  assert.equal(allowed, scenario === "budget" ? Math.ceil(groups / 2) : 0);
  if (scenario === "budget") assert(value.orders.some(row => expected.get(row.id).candidate && !row.canDispatch));
}

function assertLinks() {
  const turns = new Map(f.store.find("agentTurns", {}).map(turn => [turn.id, turn]));
  const processes = new Map();
  for (const process of f.store.find("processes", {})) {
    assert(!processes.has(process.agentId), "only one synthetic process per running Agent");
    processes.set(process.agentId, process);
  }
  // Load each collection once, then check references with Maps: linear setup validation.
  const rows = new Map(f.store.find("workOrders", {}).map(order => [order.id, order]));
  const dots = new Map(f.store.find("dots", {}).map(dot => [dot.id, dot]));
  for (const agent of f.store.find("agents", {})) {
    const order = rows.get(agent.workOrderId);
    assert(order && agent.dotId === order.dotId && agent.workspaceId === scope.workspaceId);
    assert.equal(agent.preset, "read_only");
    assert.equal(agent.effectiveNetwork, false);
    if (order.managed.agentId === agent.id) {
      const binding = managedBinding(f.store, dots.get(order.dotId), {
        workOrderId: order.id, revision: order.managed.revision,
      });
      assert(binding);
      assert.equal(order.managed.executionSessionId, binding.sessionId, "independently computed session " + order.id);
    }
    const process = processes.get(agent.id);
    if (agent.status === "running") {
      const turn = turns.get(agent.currentTurnId);
      assert(turn && process, "running Agent must own a running turn and process");
      assert.equal(turn.status, "running");
      assert.equal(turn.agentId, agent.id);
      assert.equal(turn.workOrderId, order.id);
      assert.equal(turn.dotId, order.dotId);
      assert.equal(turn.completedAt, null);
      assert.equal(agent.turnCount, turn.ordinal + 1);
      assert.equal(agent.sessionLoaded, true);
      assert.equal(process.ownerKind, "agent");
      assert.equal(process.ownerId, agent.id);
      assert.equal(process.generation, agent.generation);
      assert.equal(process.status, "running");
      assert.equal(process.machineId, null);
    } else {
      assert.equal(agent.currentTurnId, null);
      assert.equal(agent.sessionLoaded, false);
      assert.equal(process, undefined);
      if (agent.status === "queued") {
        assert.equal(agent.turnCount, 0);
        assert.equal(agent.pendingIntent, "start");
      }
    }
  }
}

async function runSample(snapshot, ordered, label) {
  console.error(label, "console snapshot");
  global.gc?.();
  const phases = {}, heapBefore = process.memoryUsage().heapUsed;
  const wholeStart = performance.now();
  let start = performance.now();
  const response = await snapshot();
  phases.consoleRequestMs = performance.now() - start;
  assert.equal(response.status, 200, "console snapshot failed");
  start = performance.now();
  const text = await response.text(), value = JSON.parse(text);
  phases.consoleDecodeMs = performance.now() - start;
  start = performance.now();
  assertRows(value, ordered);
  phases.consoleAssertMs = performance.now() - start;
  const bot = f.bot(Array.from({ length: 8 }, (_, i) => "dot_" + i));
  console.error(label, "bot /tasks");
  start = performance.now();
  const { output } = await bot.run("/tasks");
  phases.botCreateMs = performance.now() - start;
  console.error(label, "bot pre-send guard");
  start = performance.now();
  const pre = output.visible();
  phases.botPreSendMs = performance.now() - start;
  console.error(label, "bot post-send guard");
  start = performance.now();
  const post = output.visible();
  phases.botPostSendMs = performance.now() - start;
  start = performance.now();
  const botText = JSON.stringify(output.card);
  phases.botEncodeMs = performance.now() - start;
  start = performance.now();
  assert(pre && post, "both bot send guards must accept the unchanged fixture");
  assert.deepEqual(output.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1)),
    ordered.slice(0, 4).map(row => row.title));
  assert.equal(output.card.buttons.length, 5, "first page must contain four tasks and next-page button");
  phases.botAssertMs = performance.now() - start;
  const elapsedMs = performance.now() - wholeStart;
  start = performance.now();
  const first = await (await snapshot({ offset: 0, query: "", filter: "all" })).json();
  phases.firstPageMs = performance.now() - start;
  assert.deepEqual(first.orders, value.orders.slice(0, 40));
  assert.equal(first.page.more, ordered.length > 40);
  const sample = { phases: Object.fromEntries(Object.entries(phases).map(([key, value]) => [key, ms(value)])),
    elapsedMs: ms(elapsedMs), consoleBytes: Buffer.byteLength(text), botBytes: Buffer.byteLength(botText),
    heapDelta: process.memoryUsage().heapUsed - heapBefore, rss: process.memoryUsage().rss };
  console.error(label, JSON.stringify(sample));
  return sample;
}

function summarize(rows) {
  const metrics = ["elapsedMs", ...Object.keys(rows[0].phases)];
  return Object.fromEntries(metrics.map(key => {
    const sorted = rows.map(row => key === "elapsedMs" ? row.elapsedMs : row.phases[key]).sort((a, b) => a - b);
    return [key, { medianMs: sorted[Math.floor(sorted.length / 2)], p90Ms: sorted[Math.ceil(sorted.length * .9) - 1], maxMs: sorted.at(-1) }];
  }));
}

try {
  console.error("seed", scenario, orders, "orders");
  let start = performance.now();
  const maxConcurrentAgents = seed(), seedMs = ms(performance.now() - start);
  console.error("preflight", "counts, links and representative ledgers");
  start = performance.now();
  const ordered = [...expected.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  const running = scenario === "queue" ? 6 : scenario === "active" ? orders : groups;
  const queued = scenario === "queue" ? orders - 6 : scenario === "active" ? 0 : groups;
  assert.equal(f.store.count("workOrders", {}), orders);
  assert.equal(f.store.count("agents", { status: "running" }), running);
  assert.equal(f.store.count("agents", { status: "queued" }), queued);
  assert.equal(f.store.count("agents", {}), scenario === "budget" ? groups * 4 : orders);
  assert.equal(f.store.count("agentTurns", {}), scenario === "budget" ? groups * 3 : running);
  assert.equal(f.store.count("agentTurns", { status: "running" }), running);
  assert.equal(f.store.count("processes", {}), running);
  assert.equal(f.store.count("processes", { status: "running" }), running);
  assertLinks();
  // Verify both cap variants before timing, rather than adding one potentially full-store
  // goalCost query per group to setup. The timed snapshot checks every group's result.
  if (scenario === "budget") for (let group = 0; group < Math.min(groups, 2); group++) {
    const order = f.store.get("workOrders", idAt(group * 16));
    assert(order);
    assert.deepEqual(goalCost(f.store, order), { totalUsd: 5 / 8, reservedUsd: 7 / 8,
      unresolved: 0, unmetered: 0, pending: [] }, "budget ledger group " + group);
  }
  const validationMs = ms(performance.now() - start);
  const snapshot = pair();
  await runSample(snapshot, ordered, "warmup");
  for (let round = 0; round < rounds; round++) samples.push(await runSample(snapshot, ordered, "round " + (round + 1) + "/" + rounds));
  const manifest = { scenario, orders, groups, bodyBytesPerDescription: bodyBytes, maxConcurrentAgents,
    runningAgents: running, queuedAgents: queued, goalItems: 16, authorizedDots: 8, rounds };
  console.log(JSON.stringify({ formatVersion: 1, node: process.version, platform: process.platform, arch: process.arch,
    scriptInputSha256: digest(manifest), manifest, seedMs, validationMs, gc: !!global.gc,
    journalMode: f.db.get("PRAGMA journal_mode"), synchronous: f.db.get("PRAGMA synchronous"),
    expected: { visibleOrders: orders, runningTurns: running, runningProcesses: running,
      dispatchAllowed: scenario === "budget" ? Math.ceil(groups / 2) : 0,
      dispatchDeniedCandidates: scenario === "budget" ? groups + Math.floor(groups / 2) : 0,
      ...(scenario === "budget" ? { groupSpentUsd: 5 / 8, groupRemainingReservedUsd: 7 / 8 } : {}) },
    summary: summarize(samples), samples,
    coverage: "SQLite -> production restricted Hono snapshot -> JSON decode; production bot /tasks + two independent visible() guards. Assertions use the generator specification, not another handler result. Budget scenario grants request permission and exercises allowed and denied goal/own-budget paths.",
    limitations: ["Persisted projections, not executor startup, scheduler throughput or real OS concurrency. Queue uses cap 6; active explicitly raises cap to orders.",
      "No model, transport, network, browser or authentication middleware outside the restricted in-process gateway. No command submission or dispatch authorization is tested.",
      "All eight Dots and local read-only project scope are authorized; no dependency chains, revocation mutations or remote-machine failures.",
      "Timings include real production work, with assertion phases reported separately. A fresh bot is created per sample; setup/pairing and ledger preflight are outside timed rounds.",
      "Heap delta is not peak memory; RSS is sampled after each round, not peak RSS. OS filesystem caches are not flushed. Run the identical script in separate processes on each checkout and alternate version order.",
      "The SHA identifies scenario inputs, not source revision or this script. Record both checkout revisions and the script file SHA externally."],
  }, null, 2));
} finally {
  try { f?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
}
