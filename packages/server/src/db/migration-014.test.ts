// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { appendEvent } from "../store/event-log.ts";
import { ensureProjections, PROJECTION_SCHEMA_VERSION, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { fx } from "../store/fixtures.ts";
import { readFileSync } from "node:fs";
import { listMigrations, runMigrations } from "./migrate.ts";

describe("014_skills_workflows.sql", () => {
  it("从013升级保留已有待批请求，新workflow审批可写入且迁移幂等", () => {
    const db = openDatabase(":memory:", { migrate: false });
    try {
      db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
      for (const migration of listMigrations().filter((m) => m.version <= 13)) {
        db.exec(readFileSync(migration.path, "utf8"));
        db.run("INSERT INTO schema_migrations VALUES (?, ?, ?)", migration.version, migration.name, "2026-11-22T00:00:00Z");
      }
      const previous = fx.request();
      db.run("INSERT INTO requests (request_id,agent_id,dot_id,kind,status,response_capability,created_at,resolved_at,payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", previous.id, previous.agentId, previous.dotId, previous.kind, previous.status, previous.responseCapability, previous.createdAt, previous.resolvedAt, JSON.stringify(previous));
      expect(runMigrations(db)).toEqual(["014_skills_workflows.sql", "015_machines.sql", "016_builtin_runtime.sql", "017_approval_review_cost.sql", "018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
      expect(new SqliteStore(db).get("requests", previous.id)).toEqual(previous);
      const workflowRequest = fx.request({ id: "req_workflow", kind: "workflow_approval", responseCapability: "platform" });
      db.run("INSERT INTO requests (request_id,agent_id,dot_id,kind,status,response_capability,created_at,resolved_at,payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", workflowRequest.id, workflowRequest.agentId, workflowRequest.dotId, workflowRequest.kind, workflowRequest.status, workflowRequest.responseCapability, workflowRequest.createdAt, workflowRequest.resolvedAt, JSON.stringify(workflowRequest));
      expect(new SqliteStore(db).get("requests", workflowRequest.id)).toEqual(workflowRequest);
      expect(runMigrations(db)).toEqual([]);
    } finally { db.close(); }
  });

  it("四个新集合从事件重建，保留Skill旧版本、用户覆盖和产物来源；删除模型资料可重放", () => {
    const db = openDatabase(":memory:");
    try {
      const bodies = [
        { type: "skill_package.updated", payload: fx.skillPackage({ enabled: false }) },
        { type: "skill_package.updated", payload: fx.skillPackage({ id: "skill:test@2", version: "2" }) },
        { type: "model_profile.updated", payload: fx.modelProfile({ userNotes: "用户指定", enabled: false }) },
        { type: "workflow.updated", payload: fx.workflow() },
        { type: "workflow_artifact.recorded", payload: fx.workflowArtifact() },
      ] as const;
      for (const [i, body] of bodies.entries()) appendEvent(db, { eventId: `evt_${i}`, commandId: `cmd_${i}`, occurredAt: "2026-11-22T00:00:00Z", body });
      const history = db.all("SELECT payload_json FROM events ORDER BY sequence");
      ensureProjections(db);
      expect(PROJECTION_SCHEMA_VERSION).toBeGreaterThanOrEqual(10);
      const store = new SqliteStore(db);
      expect(store.find("skillPackages", { skillId: "test" }, { orderBy: "version" }).map((p) => [p.version, p.enabled])).toEqual([["1", false], ["2", true]]);
      expect(store.get("modelProfiles", "model:test")).toMatchObject({ userNotes: "用户指定", enabled: false });
      expect(store.find("workflows", { workOrderId: "wo_1", state: "awaiting_approval" })).toHaveLength(1);
      expect(store.find("workflowArtifacts", { workflowId: "wf_1", operationId: "op_design" })[0]).toMatchObject({ sourceAgentId: "ag_design", sourceTurnId: "turn_design" });
      rebuildProjections(db);
      expect(db.all("SELECT payload_json FROM events ORDER BY sequence")).toEqual(history);
      appendEvent(db, { eventId: "evt_deleted", commandId: "cmd_deleted", occurredAt: "2026-11-22T00:00:01Z", body: { type: "model_profile.deleted", payload: { id: "model:test" } } });
      rebuildProjections(db);
      expect(store.get("modelProfiles", "model:test")).toBeNull();
    } finally { db.close(); }
  });
});
