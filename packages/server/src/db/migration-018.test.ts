// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from "node:fs";
import { ANTIGRAVITY_RUNTIME_ID, BUILTIN_RUNTIME_ID, type EventBody } from "@opendots/contracts";
import { MemoryState, reviewCostInRange } from "@opendots/core";
import { describe, expect, it } from "vitest";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { ensureProjections, PROJECTION_SCHEMA_VERSION, projectionMeta, Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { openDatabase } from "./database.ts";
import { listMigrations, runMigrations } from "./migrate.ts";

const T = "2026-12-06T00:00:00.000Z";

describe("018_antigravity_runtime.sql", () => {
  it("保留 017 库的轻量助手和审核费用，重放旧事件并投影 Antigravity", () => {
    const db = openDatabase(":memory:", { migrate: false });
    try {
      db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
      for (const migration of listMigrations().filter((m) => m.version <= 17)) {
        db.exec(readFileSync(migration.path, "utf8"));
        db.run("INSERT INTO schema_migrations VALUES (?, ?, ?)", migration.version, migration.name, T);
      }
      const builtin = fx.agentRuntime({
        id: BUILTIN_RUNTIME_ID, kind: "builtin", name: "轻量助手", source: "builtin", launch: null,
        builtin: { model: null, maxModelRequests: 60, maxDurationMin: 30 },
      });
      const request = fx.request({ autoReview: {
        status: "manual", model: fx.dot().model!, policyHash: "policy", requestHash: "request", requestedAt: T,
        startedAt: T, completedAt: T, workOrderId: "wo_1", reason: "test",
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: 0.25 },
      } });
      const { antigravity: _missing, ...legacyBuiltin } = builtin;
      const legacyRuntimeEvent = { type: "runtime.updated", payload: legacyBuiltin } as EventBody;
      const reviewEvent: EventBody = { type: "request.updated", payload: request };
      const emit = (body: EventBody, id: number) => appendEvent(db, { eventId: `evt_${id}`, commandId: `cmd_${id}`, body, occurredAt: T });
      emit(legacyRuntimeEvent, 1);
      emit(reviewEvent, 2);
      db.run(
        `INSERT INTO agent_runtimes (runtime_id,kind,name,source,enabled,account_id,builtin_json,state,status_json,created_at,updated_at,payload_json)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        builtin.id, builtin.kind, builtin.name, builtin.source, Number(builtin.enabled), builtin.accountId, JSON.stringify(builtin.builtin),
        builtin.status.state, JSON.stringify(builtin.status), T, T, JSON.stringify(legacyBuiltin),
      );
      new Projector(db).upsert("requests", request);
      db.run("INSERT INTO projection_meta (name,schema_version,last_sequence) VALUES ('read_model',12,2)");

      expect(runMigrations(db)).toEqual(["018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
      expect(runMigrations(db)).toEqual([]);
      expect(db.get("SELECT builtin_json,antigravity_json FROM agent_runtimes WHERE runtime_id=?", builtin.id)).toEqual({
        builtin_json: JSON.stringify(builtin.builtin), antigravity_json: null,
      });
      expect(db.all<{ name: string }>("SELECT name FROM pragma_index_list('requests')").map(({ name }) => name)).toEqual(expect.arrayContaining([
        "requests_pending", "requests_review_by_dot_started", "requests_review_by_work_order",
      ]));
      const store = new SqliteStore(db);
      const range = { from: T, to: "2026-12-07T00:00:00.000Z" };
      expect(reviewCostInRange(store, range)).toBe(0.25);

      expect(ensureProjections(db)).toBe(true);
      expect(projectionMeta(db)?.schemaVersion).toBe(PROJECTION_SCHEMA_VERSION);
      expect(store.get("agentRuntimes", builtin.id)).toEqual(builtin);
      expect(reviewCostInRange(store, range)).toBe(0.25);

      const antigravity = fx.agentRuntime({
        id: ANTIGRAVITY_RUNTIME_ID, kind: "antigravity", name: "Antigravity", source: "builtin", enabled: false, launch: null,
        antigravity: { auth: "oauth", executable: null, configDir: null, sandbox: true },
      });
      const event: EventBody = { type: "runtime.updated", payload: antigravity };
      db.tx(() => new Projector(db).apply(emit(event, 3)));
      expect(store.get("agentRuntimes", antigravity.id)).toEqual(antigravity);
      expect(db.get("SELECT kind,builtin_json,antigravity_json FROM agent_runtimes WHERE runtime_id=?", antigravity.id)).toEqual({
        kind: "antigravity", builtin_json: null, antigravity_json: JSON.stringify(antigravity.antigravity),
      });

      rebuildProjections(db);
      const mem = new MemoryState();
      mem.applyEvent(legacyRuntimeEvent, "cmd_1");
      mem.applyEvent(reviewEvent, "cmd_2");
      mem.applyEvent(event, "cmd_3");
      expect(store.find("agentRuntimes", {})).toEqual(expect.arrayContaining(mem.find("agentRuntimes", {})));
      expect(reviewCostInRange(store, range)).toBe(reviewCostInRange(mem, range));
    } finally {
      db.close();
    }
  });
});
