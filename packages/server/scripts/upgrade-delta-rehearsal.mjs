// SPDX-License-Identifier: GPL-3.0-or-later
// X12 synthetic evidence only. This is not a production rollback or execution gate.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide } from "@opendots/core";
import { openDatabase } from "../src/db/database.ts";
import { CommandBus } from "../src/bus/command-bus.ts";
import { SqliteStore } from "../src/store/sqlite-store.ts";
import { Projector, rebuildProjections } from "../src/store/projector.ts";
import { appendEvent } from "../src/store/event-log.ts";
import { fx } from "../src/store/fixtures.ts";
import { EffectExecutor } from "../src/executor/executor.ts";
import { SqliteEffectStore } from "../src/executor/store.ts";

const at = "2026-11-17T00:00:00.000Z";
const clock = { now: () => at, nowMs: () => Date.parse(at) };
const actionId = "x12_post_upgrade_execution";
const lateTurnId = "agt_late_bill";
const newTurnId = "agt_post_upgrade";
const stringify = value => JSON.stringify(value, null, 2) + "\n";
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const quoted = name => '"' + name.replaceAll('"', '""') + '"';

// Read every application table, including events, approvals, revocations and
// effect/command ledgers. FTS shadow tables are derived and are omitted.
function snapshot(db) {
  const tables = db.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .map(row => row.name).filter(name => !/_(fts|fts_.*)$/.test(name));
  return Object.fromEntries(tables.map(name => [name,
    db.all(`SELECT * FROM ${quoted(name)}`).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]));
}

function changes(before, after) {
  return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap(table => {
    const oldRows = new Map((before[table] ?? []).map(row => [JSON.stringify(row), row]));
    const newRows = new Map((after[table] ?? []).map(row => [JSON.stringify(row), row]));
    const removed = [...oldRows].filter(([key]) => !newRows.has(key)).map(([, row]) => row);
    const added = [...newRows].filter(([key]) => !oldRows.has(key)).map(([, row]) => row);
    return removed.length || added.length ? [[table, { removed, added }]] : [];
  }));
}

function writeJson(dir, name, value) {
  writeFileSync(join(dir, name), stringify(value), { flag: "wx" });
}

function busFor(db, runtime, prefix) {
  let serial = 0;
  return new runtime.CommandBus({ db, store: new runtime.SqliteStore(db), decide: runtime.decide, clock,
    ids: { newId: kind => `${prefix}_${kind}_${++serial}` } });
}

async function accepted(bus, commandId, actor, type, payload) {
  const response = await bus.submit({ commandId, actor, issuedAt: at, body: { type, payload } });
  assert.equal(response.status, "accepted", JSON.stringify(response));
  return response;
}

async function bounded(promise) {
  let timer;
  try {
    await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("synthetic execution did not start within 10 seconds")), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

function append(db, id, body) {
  new Projector(db).apply(appendEvent(db, { eventId: id, commandId: "cmd_" + id, occurredAt: at, body }));
}

export async function rehearseUpgradeDelta({ current, backup, dir, baseline, evidenceRoot, runtime }) {
  const ownRuntime = { openDatabase, SqliteStore, CommandBus, decide, EffectExecutor, SqliteEffectStore };
  const beforeDb = runtime.openDatabase(backup);
  const backupHash = hash(backup);
  let before;
  try { before = snapshot(beforeDb); } finally { beforeDb.close(); }
  const external = [];
  const db = openDatabase(current);
  let after, postUpgradeSequence;
  try {
    const store = new SqliteStore(db);
    const effects = new SqliteEffectStore(db.raw);
    const bus = busFor(db, ownRuntime, "x12_current");
    // Reconcile the original unknown process action before allowing this one
    // new synthetic execution. Neither old action may ever reach a handler.
    await accepted(bus, "x12_current_reconcile", "runtime", "runtime.reconcile", { startedAt: at, cleanedProcessIds: [], firstStart: false });
    for (const id of ["queued", "unknown"]) assert.equal(effects.get(id).status, "cancelled");
    db.tx(() => {
      append(db, "evt_x12_agent", { type: "agent.updated", payload: fx.agent({
        id: "ag_post_upgrade", status: "starting", dotId: "dot_1", workOrderId: "wo_1",
        generation: 1, currentTurnId: newTurnId, turnCount: 1,
      }) });
      append(db, "evt_x12_turn_started", { type: "agent_turn.updated", payload: fx.agentTurn({
        id: newTurnId, agentId: "ag_post_upgrade", dotId: "dot_1", workOrderId: "wo_1", startedAt: at,
      }) });
      effects.insert({ effectId: actionId, commandId: "cmd_x12_execution", queueKey: "agent:ag_post_upgrade",
        body: { type: "agent.start", payload: { agentId: "ag_post_upgrade", generation: 1, turnId: newTurnId, text: "synthetic offline execution" } },
        availableAt: at, createdAt: at });
    });
    let started;
    const didStart = new Promise(resolve => { started = resolve; });
    const executor = new EffectExecutor({ effects, sink: bus, clock, maxAttempts: () => 1,
      // An allowlist is enforced by the actual executor, not by deleting old rows.
      canStart: record => record.effectId === actionId,
      handlers: { "agent.start": async record => {
        assert.equal(record.effectId, actionId);
        external.push({ effectId: record.effectId, turnId: newTurnId, externalReceipt: "synthetic_receipt_1", at });
        started();
        return { nativeThreadId: "synthetic_thread_1", processId: "synthetic_process_1", headCommit: null };
      } } });
    try { await executor.recoverOnStart(); executor.start(); await bounded(didStart); }
    finally { await executor.stop(); }
    await bus.idle();
    assert.equal(external.length, 1);
    assert.equal(effects.get(actionId).status, "succeeded");
    assert.equal(effects.get(actionId).attemptCount, 1);
    assert.equal(store.get("agents", "ag_post_upgrade").nativeThreadId, "synthetic_thread_1");
    // The synthetic driver ends its turn. Its bill remains unknown: completion
    // of an external action is deliberately not evidence of a zero charge.
    db.tx(() => {
      append(db, "evt_x12_turn_completed", { type: "agent_turn.updated", payload: {
        ...store.get("agentTurns", newTurnId), status: "completed", completedAt: at, endKind: "normal",
      } });
      append(db, "evt_x12_agent_archived", { type: "agent.updated", payload: {
        ...store.get("agents", "ag_post_upgrade"), status: "archived", sessionLoaded: false,
      } });
    });
    const late = { agentId: "ag_old", turnId: lateTurnId, spend: {
      seq: 1, requests: 1, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
      cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "synthetic", costUsd: 0.375,
      source: "measured", priceRef: "synthetic_late_bill", complete: true,
    } };
    await accepted(bus, "cmd:spend:agt_late_bill:1", "runtime", "agent.spend.record", late);
    assert.equal((await accepted(bus, "cmd:spend:agt_late_bill:1", "runtime", "agent.spend.record", late)).duplicate, true);
    assert.equal((await accepted(bus, "x12_stale_bill", "runtime", "agent.spend.record", late)).result.ignored, true);
    assert.equal(db.get("SELECT count(*) AS n FROM events WHERE event_type='agent_turn.updated' AND json_extract(payload_json,'$.spend.priceRef')='synthetic_late_bill'").n, 1);
    assert.equal(store.get("agentTurns", lateTurnId).spend.costUsd, 0.375);
    assert.equal(store.get("agentTurns", lateTurnId).spend.seq, 1);
    assert.equal(store.get("agentTurns", newTurnId).spend, null);
    // Real platform pause is retained alongside the stronger, test-only
    // executor gate. Pause alone permits explicit owner actions in the product.
    await accepted(bus, "x12_current_pause", "user", "platform.pause", { via: "web" });
    const factual = () => ({ events: db.all("SELECT * FROM events ORDER BY sequence"),
      effects: db.all("SELECT * FROM effects ORDER BY effect_id"),
      receipts: db.all("SELECT * FROM command_receipts ORDER BY command_id") });
    const ledger = factual();
    for (let pass = 0; pass < 2; pass++) {
      rebuildProjections(db);
      assert.deepEqual(factual(), ledger);
      assert.equal(store.get("agentTurns", lateTurnId).spend.costUsd, 0.375);
      assert.equal(store.get("agentTurns", newTurnId).spend, null);
      assert.ok(store.platformState("paused"));
    }
    assert.equal(db.get("PRAGMA integrity_check").integrity_check, "ok");
  } finally { db.close(); }

  // Restart after the new execution and late bill, not just before them. The
  // real queue may dispatch the allowlisted action if a regression requeues it;
  // the completed record must prevent that without the rollback's blanket gate.
  for (let pass = 1; pass <= 2; pass++) {
    const resumed = openDatabase(current);
    try {
      const store = new SqliteStore(resumed);
      const effects = new SqliteEffectStore(resumed.raw);
      const bus = busFor(resumed, ownRuntime, "x12_new_restart_" + pass);
      await accepted(bus, "x12_new_reconcile_" + pass, "runtime", "runtime.reconcile", { startedAt: at, cleanedProcessIds: [], firstStart: false });
      const executor = new EffectExecutor({ effects, sink: bus, clock, maxAttempts: () => 1,
        canStart: record => record.effectId === actionId,
        handlers: { "agent.start": async record => {
          external.push({ effectId: record.effectId, unexpectedReplay: true, at });
          throw new Error("completed execution replayed after restart");
        } } });
      try { await executor.recoverOnStart(); executor.start(); }
      finally { await executor.stop(); }
      await bus.idle();
      assert.equal(external.length, 1);
      assert.equal(effects.get(actionId).status, "succeeded");
      assert.equal(effects.get(actionId).attemptCount, 1);
      assert.equal(store.get("agentTurns", lateTurnId).spend.costUsd, 0.375);
      assert.equal(store.get("agentTurns", lateTurnId).spend.seq, 1);
      assert.equal(store.get("agentTurns", newTurnId).spend, null);
      assert.ok(store.platformState("paused"));
      assert.equal(resumed.get("PRAGMA integrity_check").integrity_check, "ok");
      after = snapshot(resumed);
      postUpgradeSequence = resumed.get("SELECT max(sequence) AS n FROM events").n;
    } finally { resumed.close(); }
  }

  // All writable handles are closed before copying or opening an older runtime.
  assert.throws(() => runtime.openDatabase(current), /数据库比程序新/);
  const isolated = join(dir, "x12-restored-isolated.db");
  copyFileSync(backup, isolated);
  const rollbackHash = hash(isolated);
  let isolatedAfter;
  const calls = [];
  let gateChecks = 0;
  for (let pass = 1; pass <= 2; pass++) {
    const prior = runtime.openDatabase(isolated);
    try {
      const store = new runtime.SqliteStore(prior);
      const bus = busFor(prior, runtime, "x12_old_" + pass);
      if (pass === 1) {
        // No executor/transport is started before this pause is committed.
        await accepted(bus, "x12_old_pause", "user", "platform.pause", { via: "web" });
      }
      await accepted(bus, "x12_old_reconcile_" + pass, "runtime", "runtime.reconcile", { startedAt: at, cleanedProcessIds: [], firstStart: false });
      const effects = new runtime.SqliteEffectStore(prior.raw);
      // Probe a genuinely eligible action as well: a gate that only sees an
      // empty queue cannot prove that rollback dispatch was disabled.
      if (pass === 1) effects.insert({ effectId: "x12_blocked_probe", commandId: "cmd_x12_probe", queueKey: "dot:dot_1",
        body: { type: "dot.wake", payload: { dotId: "dot_1" } }, availableAt: at, createdAt: at });
      const executor = new runtime.EffectExecutor({ effects, sink: bus, clock, maxAttempts: () => 1,
        canStart: () => { gateChecks++; return false; }, handlers: {
          "dot.wake": async record => { calls.push(record.effectId); throw new Error("rollback dispatch must remain disabled"); },
          "agent.start": async record => { calls.push(record.effectId); throw new Error("rollback replay must remain disabled"); },
        } });
      try { await executor.recoverOnStart(); executor.start(); }
      finally { await executor.stop(); }
      await bus.idle();
      assert.equal(calls.length, 0);
      assert.ok(gateChecks > 0, "rollback gate must see an eligible pending action");
      assert.equal(effects.get("x12_blocked_probe").attemptCount, 0);
      assert.equal(effects.get("x12_blocked_probe").status, "pending");
      assert.ok(store.platformState("paused"));
      assert.equal(store.get("agentTurns", lateTurnId).spend, null);
      assert.equal(store.get("agentTurns", newTurnId), null);
      assert.equal(effects.get(actionId), null);
      assert.equal(prior.get("SELECT max(version) AS v FROM schema_migrations").v, baseline.version);
      assert.equal(prior.get("PRAGMA integrity_check").integrity_check, "ok");
      isolatedAfter = snapshot(prior);
    } finally { prior.close(); }
  }
  assert.equal(hash(backup), backupHash, "independent pre-upgrade backup changed");
  assert.equal(external.length, 1);
  const delta = changes(before, after);
  assert.ok(delta.effects.added.some(row => row.effect_id === actionId && row.status === "succeeded"));
  assert.ok(delta.agent_turns.added.some(row => row.turn_id === lateTurnId || JSON.parse(row.payload_json).id === lateTurnId));
  const obligations = [
    { id: "original_unknown_action", kind: "unknown_action", effectId: "unknown", disposition: "unresolved", automaticReplayAllowed: false },
    { id: "post_upgrade_execution", kind: "execution", effectId: actionId, turnId: newTurnId, externalReceipt: external[0].externalReceipt, disposition: "unresolved", automaticReplayAllowed: false },
    { id: "post_upgrade_unknown_bill", kind: "unknown_cost", turnId: newTurnId, costUsd: null, disposition: "unresolved", automaticReplayAllowed: false },
    { id: "late_bill", kind: "late_bill", turnId: lateTurnId, costUsd: 0.375, seq: 1, presentInOldSnapshot: false, disposition: "unresolved", automaticReplayAllowed: false },
  ];
  const report = { baselineVersion: baseline.version, baselineCommit: baseline.commit, targetVersion: 36,
    syntheticOnly: true, productionRollbackSystem: false, executionCount: external.length, lateBillUsd: 0.375,
    retainedUnknownBill: true, postUpgradeSequence, rollbackDispatchCalls: calls.length, rollbackGateChecks: gateChecks,
    state: "isolated_pending_owner_reconciliation", mayResume: false, obligations };
  if (evidenceRoot) {
    const out = join(evidenceRoot, "from-" + String(baseline.version).padStart(3, "0"));
    mkdirSync(out);
    for (const [name, file] of [["baseline.db", backup], ["post-upgrade.db", current], ["restored-isolated.db", isolated]]) copyFileSync(file, join(out, name));
    writeJson(out, "difference.json", { baselineVersion: baseline.version, before, after, changes: delta, obligations });
    writeJson(out, "external-ledger.json", external);
    writeJson(out, "rollback-state.json", { ...report, baselineHashBeforeIsolation: rollbackHash, isolatedAfter,
      gate: "test-only canStart=false; no application handlers, notifications, transports or network services loaded",
      limitation: "Platform pause alone is not an absolute execution lock. This harness remains offline until every difference is reviewed; it does not implement a production resume workflow." });
    writeJson(out, "manifest.json", { ...report, files: ["baseline.db", "post-upgrade.db", "restored-isolated.db", "difference.json", "external-ledger.json", "rollback-state.json"]
      .map(name => ({ name, sha256: hash(join(out, name)) })) });
  }
  return report;
}
