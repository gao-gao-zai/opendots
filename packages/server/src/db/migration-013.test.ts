// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { openDatabase } from "./database.ts";
import { appendEvent } from "../store/event-log.ts";
import { ensureProjections, PROJECTION_SCHEMA_VERSION, projectionMeta } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";

describe("013_agent_execution_kind.sql", () => {
  it("重建旧事件补 workspace 目标，host 使用 NULL 工作区并可按执行目标查询；历史事件不变", () => {
    const db = openDatabase(":memory:");
    try {
      const legacy = { ...fx.agent() } as Record<string, unknown>;
      delete legacy.executionKind;
      delete legacy.hostEnvironment;
      delete legacy.nativeThreadEnvironmentGeneration;
      const host = { ...fx.agent({ id: "ag_host" }), workspaceId: null, executionKind: "host", hostEnvironment: { generation: 1, state: "ready", error: null }, nativeThreadEnvironmentGeneration: null };
      for (const [i, payload] of [legacy, host].entries()) appendEvent(db, { eventId: `evt_${i}`, commandId: `cmd_${i}`, occurredAt: "2026-11-22T00:00:00Z", body: { type: "agent.updated", payload } as never });
      const before = db.all("SELECT payload_json FROM events ORDER BY sequence");
      ensureProjections(db);
      expect(PROJECTION_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
      expect(projectionMeta(db)?.schemaVersion).toBe(PROJECTION_SCHEMA_VERSION);
      const store = new SqliteStore(db);
      expect(store.get("agents", String(legacy.id))).toMatchObject({ executionKind: "workspace", workspaceId: legacy.workspaceId, hostEnvironment: null });
      expect(store.find("agents", { executionKind: "host" }).map((a) => a.id)).toEqual(["ag_host"]);
      expect(db.get("SELECT workspace_id,execution_kind FROM agents WHERE agent_id='ag_host'")).toEqual({ workspace_id: null, execution_kind: "host" });
      expect(db.all("SELECT payload_json FROM events ORDER BY sequence")).toEqual(before);
    } finally { db.close(); }
  });

  it("旧事件缺少合法工作区时拒绝重建，不能擅自转换成host任务", () => {
    const db = openDatabase(":memory:");
    try {
      const payload = { ...fx.agent(), workspaceId: null } as Record<string, unknown>;
      delete payload.executionKind;
      appendEvent(db, { eventId: "evt_bad", commandId: "cmd_bad", occurredAt: "2026-11-22T00:00:00Z", body: { type: "agent.updated", payload } as never });
      expect(() => ensureProjections(db)).toThrow();
    } finally { db.close(); }
  });
});
