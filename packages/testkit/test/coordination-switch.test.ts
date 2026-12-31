// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { GoalCreate, type ConversationPlan } from "@opendots/contracts";
import { expect, test } from "vitest";
import { Scenario, webClient } from "../src/index.ts";

test("S3 disabling coordination keeps original plan cards readable and leaves the durable consumer untouched after restart", async () => {
  let sc = await Scenario.create({ http: true });
  try {
    const { cookie } = await webClient(sc);
    const dot = sc.get("dots", sc.dotId);
    const scope = { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
    const plans = async (body: Record<string, unknown>) => {
      const origin = "http://127.0.0.1:" + sc.app.http!.port;
      const res = await fetch(origin + "/api/v1/dots/" + encodeURIComponent(sc.dotId) + "/plans", { method: "POST",
        headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ ...scope, ...body }) });
      return { status: res.status, body: await res.json() as ConversationPlan & { plans: ConversationPlan[] } };
    };
    const original = await plans({ action: "preview", text: "检查 demo 的开关回读资料", requestId: randomUUID() });
    expect(original.status).toBe(200);
    await sc.settle();
    const journal = sc.app.db.all("SELECT * FROM coordination_consumer ORDER BY consumer");
    const pending = sc.app.db.all("SELECT * FROM coordination_pending ORDER BY work_order_id");
    const rechecks = sc.app.db.all("SELECT command_id FROM command_receipts WHERE command_type='coordination.recheck' AND status='accepted' ORDER BY command_id");
    sc = await sc.restart({ app: { port: 0, hostEnv: { ...sc.hostEnv, OPENDOTS_DISABLE_COORDINATION: "1" } } });
    expect((await plans({ action: "list" })).body.plans).toEqual([original.body]);
    expect((await plans({ action: "preview", text: "检查 demo 的另一项主动资料", requestId: randomUUID() })).status).toBe(200);
    const denied = await sc.try("runtime", { type: "coordination.recheck", payload: {
      workOrderId: "not-an-execution", revision: 1, sourceSequence: 1,
    } });
    expect(denied).toMatchObject({ status: "rejected", code: "invalid_state" });
    expect(denied.status === "rejected" && denied.message).toContain("自动跟进已关闭");
    await sc.settle();
    expect(sc.app.db.all("SELECT * FROM coordination_consumer ORDER BY consumer")).toEqual(journal);
    expect(sc.app.db.all("SELECT * FROM coordination_pending ORDER BY work_order_id")).toEqual(pending);
    expect(sc.app.db.all("SELECT command_id FROM command_receipts WHERE command_type='coordination.recheck' AND status='accepted' ORDER BY command_id"))
      .toEqual(rechecks);
    expect(sc.find("agents")).toEqual([]);
    expect(sc.model.requests).toHaveLength(0);
  } finally { await sc.close(); }
});

test("S3 the app boundary refuses a fresh multi-item approval when coordination is disabled", async () => {
  let sc = await Scenario.create();
  try {
    sc = await sc.restart({ app: { hostEnv: { ...sc.hostEnv, OPENDOTS_DISABLE_COORDINATION: "1" } } });
    const workspace = sc.one("workspaces", { projectId: sc.projectId, kind: "project_root" });
    const item = { dotId: sc.dotId, title: "只读检查", description: "核对已有文档，不写入、不联网", criteria: ["给出核对依据"],
      scope: { kind: "project" as const, projectId: sc.projectId, workspaceId: workspace.id } };
    const goal = GoalCreate.parse({ title: "两个结果", items: [item, { ...item, title: "第二项只读检查" }] });
    const planId = randomUUID();
    const outcome = await sc.try("user", { type: "goal.approve_plan", payload: {
      planId, index: 0, version: "a".repeat(64), fingerprint: "b".repeat(64), expires: sc.app.clock.nowMs() + 600_000, goal,
      dispatch: { runtimeId: "rt:codex", runtimeVersion: { accountId: "synthetic-account", updatedAt: "synthetic-version", defaultModel: "gpt-fake" } },
    } }, `cmd:plan:${planId}:0`);
    expect(outcome).toMatchObject({ status: "rejected", code: "invalid_state" });
    expect(outcome.status === "rejected" && outcome.message).toContain("自动跟进已关闭");
    expect(sc.find("workOrders")).toEqual([]);
    expect(sc.find("agents")).toEqual([]);
    expect(sc.events("goal.created")).toEqual([]);
  } finally { await sc.close(); }
});

test("S3 the coordination switch preserves an explicit old-path read-only check and its stop", async () => {
  let sc = await Scenario.create();
  try {
    sc = await sc.restart({ app: { hostEnv: { ...sc.hostEnv, OPENDOTS_DISABLE_COORDINATION: "1" } } });
    const workspace = sc.one("workspaces", { projectId: sc.projectId, kind: "project_root" });
    const result = await sc.run("user", { type: "agent.spawn", payload: { dotId: sc.dotId, workspaceId: workspace.id,
      title: "本人主动只读检查", brief: "核对 README，只读且不联网", preset: "read_only" } }) as { agentId: string };
    await sc.settle();
    expect(sc.codex.session(result.agentId)?.turns).toHaveLength(1);
    expect(sc.get("agents", result.agentId).preset).toBe("read_only");
    expect((await sc.try("user", { type: "agent.stop", payload: { agentId: result.agentId, by: "user" } })).status).toBe("accepted");
    await sc.settle();
    expect(sc.codex.session(result.agentId)?.turns).toHaveLength(1);
    expect(sc.get("agents", result.agentId).status).not.toBe("running");
  } finally { await sc.close(); }
});
