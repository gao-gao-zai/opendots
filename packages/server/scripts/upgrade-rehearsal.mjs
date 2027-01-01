// SPDX-License-Identifier: GPL-3.0-or-later
// node packages/server/scripts/upgrade-rehearsal.mjs <018 源码目录> [032 源码目录] [本轮私有证据目录]
// 仅打开脚本自己创建的临时数据库。在独立副本上实际运行两版的对账与队列，仅使用离线处理器，不启动服务或外部进程。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { rehearseRestart } from "../src/executor/recovery-rehearsal-testing.ts";
import { legacyWork } from "@opendots/core";
import { runMigrations } from "../src/db/migrate.ts";
import { openDatabase } from "../src/db/database.ts";
import { ensureProjections, rebuildProjections } from "../src/store/projector.ts";
import { SqliteStore } from "../src/store/sqlite-store.ts";
import { rehearseUpgradeDelta } from "./upgrade-delta-rehearsal.mjs";

assert.ok(process.argv.length >= 3 && process.argv.length <= 5, "需要 018 源码目录，可另附 032 源码目录和本轮私有证据目录");
const baselines = [{ dir: resolve(process.argv[2]), version: 18, commit: "3b9187a6372c123fd2d409c7511ce6276c39e144" }];
if (process.argv[3]) baselines.push({ dir: resolve(process.argv[3]), version: 32, commit: "fadea4cd7f0f224f0d4074a4d2ca066a0e1231c7" });
const evidenceRoot = process.argv[4] ? resolve(process.argv[4]) : null;
// Exclusive creation prevents accidentally merging this run's evidence with an older run.
if (evidenceRoot) mkdirSync(evidenceRoot, { recursive: false });
const reports = [];
for (const baseline of baselines) {
const old = baseline.dir;
const git = (...args) => execFileSync("git", ["-C", old, ...args], { encoding: "utf8" }).trim();
assert.equal(git("rev-parse", "HEAD"), baseline.commit);
assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
const load = (file) => import(pathToFileURL(join(old, "packages/server/src", file)).href);
const { openDatabase: openOld } = await load("db/database.ts");
const { SqliteStore: OldStore } = await load("store/sqlite-store.ts");
const { Projector } = await load("store/projector.ts");
const { appendEvent } = await load("store/event-log.ts");
const { fx } = await load("store/fixtures.ts");
const now = "2026-11-15T00:00:00.000Z";

function seed(db) {
  const projector = new Projector(db);
  const events = [
    { type: "dot.created", payload: fx.dot({ permissionCeiling: "read_only" }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_old", status: "archived" }) },
    { type: "agent_turn.updated", payload: fx.agentTurn({ id: "agt_late_bill", agentId: "ag_old", dotId: "dot_1", workOrderId: "wo_1", status: "interrupted", startedAt: now, completedAt: now, endKind: "interrupt" }) },
    { type: "work_order.updated", payload: fx.workOrder({ status: "working" }) },
    { type: "agent.updated", payload: fx.agent({ status: "waiting", workOrderId: "wo_1", generation: 1 }) },
    { type: "dot.turn.updated", payload: fx.dotTurn({ startedAt: now, endedAt: now, modelRequests: 1, costUsd: 0.25 }) },
    { type: "request.updated", payload: fx.request() },
    { type: "delivery.updated", payload: fx.delivery({ text: "synthetic waiting message" }) },
  ];
  db.tx(() => {
    events.forEach((body, i) => projector.apply(appendEvent(db, {
      body, commandId: "cmd_" + i, eventId: "evt_" + i, occurredAt: now,
    })));
    for (const [id, status] of [["queued", "pending"], ["sent", "succeeded"], ["unknown", "running"]]) {
      db.run(
        "INSERT INTO effects (effect_id,command_id,queue_key,effect_type,payload_json,status,attempt_count,available_at,created_at,updated_at,completed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        id, "cmd_3", "agent:ag_1", "agent.start", JSON.stringify({ agentId: "ag_1", generation: 1, turnId: "agt_1", text: "offline" }),
        status, id === "queued" ? 0 : 1, now, now, now, id === "sent" ? now : null,
      );
    }
  });
}

function verify(db, store, version) {
  assert.equal(db.get("SELECT max(version) AS v FROM schema_migrations").v, version);
  assert.equal(db.get("PRAGMA integrity_check").integrity_check, "ok");
  assert.equal(store.get("workOrders", "wo_1").status, "working");
  assert.equal(store.get("dots", "dot_1").permissionCeiling, "read_only");
  assert.equal(store.get("agents", "ag_old").status, "archived");
  assert.equal(store.get("agents", "ag_1").status, "waiting");
  assert.equal(store.find("dotTurns", {})[0].costUsd, 0.25);
  assert.equal(store.get("agentTurns", "agt_late_bill").status, "interrupted");
  assert.equal(store.get("agentTurns", "agt_late_bill").spend, null);
  assert.equal(db.get("SELECT count(*) AS n FROM events").n, 8);
  assert.equal(store.get("requests", "req_1").status, "pending");
  assert.equal(store.find("deliveries", {})[0].text, "synthetic waiting message");
  assert.deepEqual(db.all("SELECT effect_id,status,attempt_count FROM effects ORDER BY effect_id").map(Object.values), [
    ["queued", "pending", 0], ["sent", "succeeded", 1], ["unknown", "running", 1],
  ]);
}

const dir = mkdtempSync(join(tmpdir(), "opendots-rehearsal-"));
const original = join(dir, "original.db");
const backup = join(dir, "backup.db");
const current = join(dir, "current.db");
const restored = join(dir, "restored.db");
try {
  const source = openOld(original);
  try {
    seed(source);
    verify(source, new OldStore(source), baseline.version);
  } finally { source.close(); }
  // 仅在旧库已关闭的条件下复制。独立保留升级前副本，绝不在它上面试开新程序。
  copyFileSync(original, backup);
  copyFileSync(backup, current);
  if (baseline.version < 31) {
  // Abort migration 031 after its DDL, before its receipt. The new process
  // must see 030, with the original effect ledger unclaimed and no partial 031.
  const interrupted = openDatabase(current, { migrate: false });
  try {
    interrupted.exec(`CREATE TEMP TRIGGER interrupt_last BEFORE INSERT ON schema_migrations
      WHEN NEW.version = 31 BEGIN SELECT RAISE(ABORT, 'C53 interrupted migration'); END`);
    assert.throws(() => runMigrations(interrupted), /C53 interrupted migration/);
  } finally { interrupted.close(); }
  const recovery = openDatabase(current, { migrate: false });
  try {
    verify(recovery, new SqliteStore(recovery), 30);
    assert.equal(recovery.get("SELECT type FROM sqlite_master WHERE name='current_order_summaries'").type, "table");
  } finally { recovery.close(); }
  const steering = openDatabase(current, { migrate: false });
  try {
    steering.exec("CREATE TEMP TRIGGER interrupt_steering BEFORE INSERT ON schema_migrations " +
      "WHEN NEW.version = 32 BEGIN SELECT RAISE(ABORT, 'C64 interrupted steering index'); END");
    assert.throws(() => runMigrations(steering), /C64 interrupted steering index/);
    verify(steering, new SqliteStore(steering), 31);
    assert.equal(steering.all("SELECT name FROM sqlite_master WHERE name='agents_pending_steer'").length, 0);
    console.log("PASS C64 interrupted 032, retained 031, no partial steering index");
  } finally { steering.close(); }
  }
  const plans = openDatabase(current, { migrate: false });
  try {
    plans.exec("CREATE TEMP TRIGGER interrupt_plans BEFORE INSERT ON schema_migrations " +
      "WHEN NEW.version = 33 BEGIN SELECT RAISE(ABORT, 'S2 interrupted plans'); END");
    assert.throws(() => runMigrations(plans), /S2 interrupted plans/);
    verify(plans, new SqliteStore(plans), 32);
    assert.equal(plans.all("SELECT name FROM sqlite_master WHERE name GLOB 'conversation_plan_*'").length, 0);
    console.log("PASS S2 interrupted 033, retained 032, no partial plans index");
  } finally { plans.close(); }
  const coordination = openDatabase(current, { migrate: false });
  try {
    coordination.exec("CREATE TEMP TRIGGER interrupt_coordination BEFORE INSERT ON schema_migrations " +
      "WHEN NEW.version = 34 BEGIN SELECT RAISE(ABORT, 'S3 interrupted coordination'); END");
    assert.throws(() => runMigrations(coordination), /S3 interrupted coordination/);
    verify(coordination, new SqliteStore(coordination), 33);
    assert.equal(coordination.all("SELECT name FROM sqlite_master WHERE name GLOB 'coordination_*'").length, 0);
    console.log("PASS S3 interrupted 034, retained 033, no partial coordination tables or indexes");
  } finally { coordination.close(); }
  const activity = openDatabase(current, { migrate: false });
  try {
    activity.exec("CREATE TEMP TRIGGER interrupt_activity BEFORE INSERT ON schema_migrations " +
      "WHEN NEW.version = 35 BEGIN SELECT RAISE(ABORT, 'S4 interrupted activity'); END");
    assert.throws(() => runMigrations(activity), /S4 interrupted activity/);
    verify(activity, new SqliteStore(activity), 34);
    assert.equal(activity.all("SELECT name FROM sqlite_master WHERE name GLOB 'activity_*'").length, 0);
    console.log("PASS S4 interrupted 035, retained 034, no partial activity projection");
  } finally { activity.close(); }
  const responsibilities = openDatabase(current, { migrate: false });
  try {
    responsibilities.exec("CREATE TEMP TRIGGER interrupt_responsibilities BEFORE INSERT ON schema_migrations " +
      "WHEN NEW.version = 36 BEGIN SELECT RAISE(ABORT, 'S5 interrupted responsibilities'); END");
    assert.throws(() => runMigrations(responsibilities), /S5 interrupted responsibilities/);
    verify(responsibilities, new SqliteStore(responsibilities), 35);
    assert.equal(responsibilities.all("SELECT name FROM sqlite_master WHERE name GLOB 'watch_*' OR name GLOB 'experience_*'").length, 0);
    console.log("PASS S5 interrupted 036, retained 035, no partial watches or experience");
  } finally { responsibilities.close(); }
  const fallback = join(dir, "interrupted-restore.db");
  copyFileSync(backup, fallback);
  const prior = openOld(fallback);
  try { verify(prior, new OldStore(prior), baseline.version); } finally { prior.close(); }
  console.log("PASS interrupted migrations and independent restore", baseline.version);
  for (let round = 1; round <= 2; round++) {
    const db = openDatabase(current);
    try {
      assert.equal(rebuildProjections(db), 8);
      assert.equal(ensureProjections(db), false);
      const store = new SqliteStore(db);
      verify(db, store, 36);
      assert.equal(db.all("SELECT name FROM sqlite_master WHERE name GLOB 'activity_*'").length, 10);
      assert.deepEqual(db.all("SELECT * FROM activity_invalid_orders"), db.all("SELECT * FROM activity_invalid_evidence"));
      for (const name of ["coordination_consumer", "coordination_pending", "coordination_pending_ready", "coordination_rotation", "coordination_rotation_order"])
        assert.ok(db.get("SELECT 1 FROM sqlite_master WHERE name=?", name), name);
      assert.equal(db.all("SELECT name FROM sqlite_master WHERE name GLOB 'conversation_plan_*'").length, 3);
      assert.ok(db.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name='agents_pending_steer'"));
      assert.equal(store.get("workOrders", "wo_1").managed, undefined);
      assert.ok(legacyWork(store, "dot_1").length >= 3);
      const indexes = db.all("PRAGMA index_list(work_orders)").map((row) => row.name);
      for (const index of ["work_orders_by_updated", "work_orders_by_dot_updated", "work_orders_by_goal"]) assert.ok(indexes.includes(index));
      console.log("PASS schema 36, projection rebuild", round);
    } finally { db.close(); }
  }
  assert.throws(() => openOld(current), /数据库比程序新/);
  copyFileSync(backup, restored);
  assert.ok(readFileSync(original).equals(readFileSync(restored)));
  const rollback = openOld(restored);
  try {
    verify(rollback, new OldStore(rollback), baseline.version);
  } finally { rollback.close(); }
  const migratedQueue = join(dir, "queue-036.db");
  const restoredQueue = join(dir, "queue-" + baseline.version + ".db");
  copyFileSync(current, migratedQueue);
  copyFileSync(restored, restoredQueue);
  await rehearseRestart(migratedQueue, undefined, true);
  await rehearseRestart(restoredQueue, {
    openDatabase: openOld, SqliteStore: OldStore,
    decide: (await load("../../core/src/decide.ts")).decide,
    CommandBus: (await load("bus/command-bus.ts")).CommandBus,
    EffectExecutor: (await load("executor/executor.ts")).EffectExecutor,
    SqliteEffectStore: (await load("executor/store.ts")).SqliteEffectStore,
  }, true);
  console.log("PASS C80 reconciled 036 and restored", baseline.version, "two starts each, one safe wake, no process replay");
  assert.ok(readFileSync(original).equals(readFileSync(restored)));
  assert.ok(readFileSync(original).equals(readFileSync(backup)));
  const report = await rehearseUpgradeDelta({ current, backup, dir, baseline,
    evidenceRoot, runtime: { openDatabase: openOld, SqliteStore: OldStore,
      decide: (await load("../../core/src/decide.ts")).decide,
      CommandBus: (await load("bus/command-bus.ts")).CommandBus,
      EffectExecutor: (await load("executor/executor.ts")).EffectExecutor,
      SqliteEffectStore: (await load("executor/store.ts")).SqliteEffectStore } });
  reports.push(report);
  console.log("PASS", baseline.version, "→ 36, interrupted/rebuilt/restarted, delta retained and rollback isolated");
} catch (error) {
  // Preserve only databases created by this run, after the nested finally blocks
  // have closed them. Failed rehearsals must retain their first failure evidence.
  if (evidenceRoot) {
    const failed = join(evidenceRoot, "failed-from-" + String(baseline.version).padStart(3, "0"));
    mkdirSync(failed);
    for (const [name, file] of [["original.db", original], ["backup.db", backup], ["current.db", current],
      ["restored.db", restored], ["restored-isolated.db", join(dir, "x12-restored-isolated.db")]]) {
      if (existsSync(file)) copyFileSync(file, join(failed, name));
    }
    writeFileSync(join(failed, "failure.json"), JSON.stringify({ syntheticOnly: true,
      baselineVersion: baseline.version, baselineCommit: baseline.commit,
      status: "failed", mayResume: false, error: String(error?.stack ?? error),
    }, null, 2) + "\n", { flag: "wx" });
  }
  throw error;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
}
if (evidenceRoot) writeFileSync(join(evidenceRoot, "summary.json"), JSON.stringify({
  syntheticOnly: true, productionRollbackSystem: false, baselines: reports,
  limitation: "Offline handlers only. No installer, user database, real model, external action or production rollback was exercised.",
}, null, 2) + "\n", { flag: "wx" });
