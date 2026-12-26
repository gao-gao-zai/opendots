// SPDX-License-Identifier: GPL-3.0-or-later
// node packages/server/scripts/upgrade-rehearsal.mjs <已安装依赖的 v0.1.0-rc.1 源码目录>
// 仅打开脚本自己创建的临时数据库。两套代码都不启动服务、执行器或效果队列。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { legacyWork } from "@opendots/core";
import { openDatabase } from "../src/db/database.ts";
import { ensureProjections, rebuildProjections } from "../src/store/projector.ts";
import { SqliteStore } from "../src/store/sqlite-store.ts";

assert.equal(process.argv.length, 3, "需要提供受信任的旧版本源码目录");
const old = resolve(process.argv[2]);
const git = (...args) => execFileSync("git", ["-C", old, ...args], { encoding: "utf8" }).trim();
assert.equal(git("rev-parse", "HEAD"), "3b9187a6372c123fd2d409c7511ce6276c39e144");
assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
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
    verify(source, new OldStore(source), 18);
  } finally { source.close(); }
  // 仅在旧库已关闭的条件下复制。独立保留升级前副本，绝不在它上面试开新程序。
  copyFileSync(original, backup);
  copyFileSync(backup, current);
  for (let round = 1; round <= 2; round++) {
    const db = openDatabase(current);
    try {
      assert.equal(rebuildProjections(db), 7);
      assert.equal(ensureProjections(db), false);
      const store = new SqliteStore(db);
      verify(db, store, 26);
      assert.equal(store.get("workOrders", "wo_1").managed, undefined);
      assert.ok(legacyWork(store, "dot_1").length >= 3);
      const indexes = db.all("PRAGMA index_list(work_orders)").map((row) => row.name);
      for (const index of ["work_orders_by_updated", "work_orders_by_dot_updated", "work_orders_by_goal"]) assert.ok(indexes.includes(index));
      console.log("PASS schema 26, projection rebuild", round);
    } finally { db.close(); }
  }
  assert.throws(() => openOld(current), /数据库比程序新/);
  copyFileSync(backup, restored);
  assert.ok(readFileSync(original).equals(readFileSync(restored)));
  const rollback = openOld(restored);
  try {
    verify(rollback, new OldStore(rollback), 18);
  } finally { rollback.close(); }
  assert.ok(readFileSync(original).equals(readFileSync(backup)));
  console.log("PASS 18 → 26, old app refused migrated database, restored 18, effects unchanged");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
