// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（D-356～D-363）：迁移 016（agent_runtimes.kind 放开 builtin、新增 builtin_json）与投影版本 12。
import { readFileSync } from "node:fs";
import type { EventBody } from "@opendots/contracts";
import { MemoryState } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "./database.ts";
import { listMigrations, runMigrations } from "./migrate.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { ensureProjections, PROJECTION_SCHEMA_VERSION, projectionMeta, Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";

const T = "2026-12-06T00:00:00.000Z";
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const cols = (db: Db, t: string) => db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${t}')`).map((r) => r.name);
const indexes = (db: Db, t: string) => db.all<{ name: string }>(`SELECT name FROM pragma_index_list('${t}')`).map((r) => r.name);

function m7Database(): Db {
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
  for (const m of listMigrations().filter((x) => x.version <= 15)) {
    db.exec(readFileSync(m.path, "utf8"));
    db.run("INSERT INTO schema_migrations VALUES (?, ?, ?)", m.version, m.name, T);
  }
  return db;
}

describe("016_builtin_runtime.sql", () => {
  it("从 015 升级到 016 保留已有本机与远端条目，放开 kind='builtin' 并保留索引和 CHECK", () => {
    const db = m7Database();
    db.run(
      "INSERT INTO agent_runtimes (runtime_id, kind, name, source, enabled, account_id, state, status_json, created_at, updated_at, payload_json, machine_id) VALUES ('rt:codex', 'codex', 'codex', 'builtin', 1, 'acc:codex:default', 'ready', '{}', ?, ?, '{}', '')",
      T,
      T,
    );
    db.run(
      "INSERT INTO agent_runtimes (runtime_id, kind, name, source, enabled, account_id, state, status_json, created_at, updated_at, payload_json, machine_id) VALUES ('rt:codex@mch_1', 'codex', 'Codex@gpu-1', 'machine', 1, 'acc:codex@mch_1', 'ready', '{}', ?, ?, '{}', 'mch_1')",
      T,
      T,
    );

    expect(runMigrations(db)).toEqual(["016_builtin_runtime.sql", "017_approval_review_cost.sql", "018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(cols(db, "agent_runtimes")).toContain("builtin_json");
    expect(indexes(db, "agent_runtimes")).toEqual(expect.arrayContaining(["agent_runtimes_by_name", "agent_runtimes_by_machine"]));

    expect(db.get("SELECT runtime_id, kind, builtin_json, machine_id FROM agent_runtimes WHERE runtime_id = 'rt:codex'")).toEqual({
      runtime_id: "rt:codex",
      kind: "codex",
      builtin_json: null,
      machine_id: "",
    });
    expect(db.get("SELECT runtime_id, machine_id FROM agent_runtimes WHERE runtime_id = 'rt:codex@mch_1'")).toEqual({
      runtime_id: "rt:codex@mch_1",
      machine_id: "mch_1",
    });

    // 允许写入 kind='builtin'
    db.run(
      "INSERT INTO agent_runtimes (runtime_id, kind, name, source, enabled, account_id, builtin_json, state, status_json, created_at, updated_at, payload_json, machine_id) VALUES ('rt:builtin', 'builtin', '轻量助手', 'builtin', 0, 'acc:builtin', '{\"model\":null,\"maxModelRequests\":60,\"maxDurationMin\":30}', 'unknown', '{}', ?, ?, '{}', '')",
      T,
      T,
    );
    expect(db.get("SELECT kind, name, builtin_json FROM agent_runtimes WHERE runtime_id = 'rt:builtin'")).toEqual({
      kind: "builtin",
      name: "轻量助手",
      builtin_json: "{\"model\":null,\"maxModelRequests\":60,\"maxDurationMin\":30}",
    });

    // 仍然拒绝非法 kind 和重复名字
    expect(() =>
      db.run(
        "INSERT INTO agent_runtimes (runtime_id, kind, name, source, enabled, account_id, state, status_json, created_at, updated_at, payload_json, machine_id) VALUES ('rt:bad', 'invalid', 'bad', 'local', 0, 'acc:bad', 'unknown', '{}', ?, ?, '{}', '')",
        T,
        T,
      ),
    ).toThrow();
    expect(() =>
      db.run(
        "INSERT INTO agent_runtimes (runtime_id, kind, name, source, enabled, account_id, state, status_json, created_at, updated_at, payload_json, machine_id) VALUES ('rt:dup', 'builtin', '轻量助手', 'local', 0, 'acc:dup', 'unknown', '{}', ?, ?, '{}', '')",
        T,
        T,
      ),
    ).toThrow();

    expect(runMigrations(db)).toEqual([]);
  });

  it("投影版本 12 重建时为旧 runtime.updated 事件补 builtin: null", () => {
    expect(PROJECTION_SCHEMA_VERSION).toBeGreaterThanOrEqual(12);
    const db = openDatabase(":memory:");
    dbs.push(db);
    const store = new SqliteStore(db);
    const projector = new Projector(db);
    const mem = new MemoryState();
    const legacyRt = { ...fx.agentRuntime() } as Record<string, unknown>;
    delete legacyRt.builtin;
    const body = { type: "runtime.updated", payload: legacyRt } as EventBody;

    db.tx(() => {
      const e = appendEvent(db, { eventId: "evt_1", body, commandId: "cmd_1", occurredAt: T });
      projector.apply(e);
      mem.applyEvent(body, "cmd_1");
    });

    db.run("UPDATE projection_meta SET schema_version = 11");
    expect(ensureProjections(db)).toBe(true);
    expect(projectionMeta(db)?.schemaVersion).toBe(PROJECTION_SCHEMA_VERSION);
    expect(store.get("agentRuntimes", "rt:acp:local-1")?.builtin).toBeNull();
    expect(store.get("agentRuntimes", "rt:acp:local-1")).toEqual(mem.get("agentRuntimes", "rt:acp:local-1"));

    rebuildProjections(db);
    expect(store.get("agentRuntimes", "rt:acp:local-1")).toEqual(mem.get("agentRuntimes", "rt:acp:local-1"));
  });
});


describe("轻量助手建议请求迁移", () => {
  it("保留旧请求和索引，允许持久建议并保留kind约束", () => {
    const db = m7Database();
    db.run("INSERT INTO requests (request_id,kind,status,response_capability,created_at,payload_json) VALUES ('old','dot_proposal','pending','platform',?,'{}')", T);
    runMigrations(db);
    expect(db.get("SELECT kind,status FROM requests WHERE request_id='old'")).toEqual({ kind: "dot_proposal", status: "pending" });
    db.run("INSERT INTO requests (request_id,kind,status,response_capability,created_at,payload_json) VALUES ('suggest','builtin_suggestion','pending','platform',?,'{}')", T);
    expect(db.get("SELECT kind FROM requests WHERE request_id='suggest'")).toEqual({ kind: "builtin_suggestion" });
    expect(indexes(db, "requests")).toContain("requests_pending");
    expect(() => db.run("INSERT INTO requests (request_id,kind,status,response_capability,created_at,payload_json) VALUES ('bad','execute','pending','platform',?,'{}')", T)).toThrow();
  });
});
