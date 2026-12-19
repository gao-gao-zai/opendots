// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { CommandBody, goalReport, goalSummary } from "@opendots/contracts";
import { boot, endTurn, report, setup, spawn, MODEL } from "./regress/helpers.ts";
import { setupA } from "./m2-a-helpers.ts";
import { managedAgentProblem } from "../src/index.ts";

function fixture() {
  const ctx = setup();
  const { s, dotId, projectId, rootWs } = ctx;
  const item = { dotId, title: "整理", description: "列出发现", criteria: ["有出处"], scope: { kind: "materials" } };
  const project = { ...item, title: "审查", scope: { kind: "project", projectId, workspaceId: rootWs } };
  const create = (...items: unknown[]) => CommandBody.parse({ type: "goal.create", payload: { title: "发布准备", items } });
  const open = (...items: unknown[]) => (s.run("user", create(...items)).result as { workOrderIds: string[] }).workOrderIds;
  return { ...ctx, item, project, open, create };
}
const dispatch = (workOrderId: string, revision = 1) => CommandBody.parse({ type: "work_order.dispatch",
  payload: { workOrderId, revision, runtimeId: "rt:codex", preset: "read_only" } });
const review = (workOrderId: string, revision = 1, status = "passed", n = 1) => CommandBody.parse({ type: "work_order.review",
  payload: { workOrderId, revision, criterionId: `r${revision}-c${n}`, status, evidence: "对照记录 A" } });
const control = (workOrderId: string, revision: number, action: string) => CommandBody.parse({ type: "work_order.control",
  payload: { workOrderId, revision, action, ...(action === "revise" ? { description: "新范围", criteria: ["有记录"] } : {}) } });

it("rejects cycles, missing grants, mismatched targets and duplicate criteria atomically", () => {
  const { s, item, project, create } = fixture();
  for (const invalid of [
    { ...item, dependsOn: [1] }, { ...item, dependsOn: [2] }, { ...item, criteria: ["x", "x"] },
    { ...project, scope: { ...project.scope, workspaceId: "ws_other" } },
    { ...item, scope: { kind: "project", projectId: "prj_other" } },
    { ...item, scope: { kind: "host", machineId: null } },
  ]) expect(s.try("user", create(item, invalid))).toMatchObject({ ok: false });
  expect(s.try("dot", create(item))).toMatchObject({ ok: false });
  expect(s.state.find("workOrders", {})).toHaveLength(0);
});
it("waits for all upstream evidence, rejects legacy completion and new execution outside a scope", () => {
  const { s, item, project, open } = fixture();
  const [a, b] = open({ ...item, criteria: ["包含依据", "评估影响"] }, { ...project, dependsOn: [0] }) as [string, string];
  expect(s.try("user", dispatch(a))).toMatchObject({ ok: false });
  expect(s.try("dot", { type: "work_order.update", payload: { dotId: item.dotId, workOrderId: a, status:"completed", result: "x" } })).toMatchObject({ ok: false });
  s.run("user", review(a));
  expect(goalReport([s.get("workOrders", a)])).toBeNull();
  expect(goalReport([s.get("workOrders", a), s.get("workOrders", b)])?.rows).toMatchObject([
    { passed: 1, unchecked: ["评估影响"], checks: 0 }, { status: "等待前置项" },
  ]);
  expect(s.try("user", review(a))).toMatchObject({ ok: false });
  expect(s.try("user", dispatch(b))).toMatchObject({ ok: false });
  expect(s.try("user", review(b))).toMatchObject({ ok: false });
  s.run("user", review(a, 1, "passed", 2));
  expect(s.get("workOrders", a).status).toBe("completed");
  s.run("user", dispatch(b));
  expect(s.try("user", dispatch(b))).toMatchObject({ ok: false });
  const id = s.get("workOrders", b).managed!.agentId!;
  boot(s, id);
  report(s, id);
  expect(s.try("user", review(b))).toMatchObject({ ok: false });
  endTurn(s, id);
  expect(s.get("workOrders", b).status).toBe("working");
  s.run("user", review(b));
  expect(s.get("workOrders", b).status).toBe("completed");
  expect(goalSummary([s.get("workOrders", a), s.get("workOrders", b)]).status).toBe("completed");
});
it("invalidates a launch on pause and rejects stale controls", () => {
  const { s, project, open } = fixture();
  const id = open(project)[0]!;
  s.run("user", dispatch(id));
  const agent = s.get("agents", s.get("workOrders", id).managed!.agentId!);
  expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeNull();
  s.run("user", control(id, 1, "pause"));
  expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeTruthy();
  expect(s.try("user", control(id, 1, "resume"))).toMatchObject({ ok: false });
  expect(s.try("user", review(id, 2))).toMatchObject({ ok: false });
});

it.each(["bot", "console"])("requires the originating %s permit at dequeue and launch", origin => {
  const { s, dotId, rootWs, project, open } = fixture();
  const id = open(project)[0]!;
  const key = "cmd:" + origin + ":controller:request";
  let granted = true;
  Object.assign(s.state, { permitCurrent: (source: string, dot: string) => granted && source === key && dot === dotId });
  s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
  const blocker = spawn(s, dotId, rootWs, { preset: "read_only" });
  boot(s, blocker.agentId);
  s.run("user", dispatch(id), key);
  const agentId = s.get("workOrders", id).managed!.agentId!;
  const agent = s.get("agents", agentId);
  expect(agent.status).toBe("queued");
  expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeNull();
  granted = false;
  report(s, blocker.agentId);
  endTurn(s, blocker.agentId);
  expect(managedAgentProblem(s.state, agent, agent.createdAt)).toContain("撤销");
  expect(s.get("agents", agentId).status).toBe("queued");
  expect(s.pending("agent.start").some(e => "agentId" in e.body.payload && e.body.payload.agentId === agentId)).toBe(false);
  s.run("user", control(id, 1, "pause"));
  expect(s.get("workOrders", id).managed!.paused).toBe(true);
});
it("preserves failed evidence on revision and never replays a prior verdict", () => {
  const { s, item, open } = fixture();
  const id = open(item)[0]!;
  s.run("user", review(id, 1, "failed"));
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
  s.run("user", control(id, 1, "revise"));
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
  s.run("user", review(id, 2));
  expect(s.get("workOrders", id).managed!.history[0]!.criteria[0]!.status).toBe("failed");
});
it("does not accept an unreported execution", () => {
  const { s, project, open } = fixture();
  const id = open(project)[0]!;
  s.run("user", dispatch(id));
  const agentId = s.get("workOrders", id).managed!.agentId!;
  boot(s, agentId);
  endTurn(s, agentId);
  expect(s.pending("agent.followup_report")).toHaveLength(0);
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
});

it("never opens a new paid turn after the account resets", () => {
  const { s, project, open } = fixture();
  const id = open(project)[0]!;
  s.run("user", dispatch(id));
  const agentId = s.get("workOrders", id).managed!.agentId!;
  boot(s, agentId);
  s.ingest(agentId, { type: "limit.reached", resetsAt: "2026-01-01T05:00:00.000Z", message: "limit" });
  endTurn(s, agentId, "failed", { kind: "usage_limit", message: "usage limit" });
  expect(s.get("agents", agentId)).toMatchObject({ status: "idle", limited: null, pendingIntent: null });
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
});

it("replaces only paused work with a fresh order and moves dependency edges without handing off private records", () => {
  const { s, item, open } = fixture();
  const [id, downstream] = open({ ...item, description: "旧单私密材料", budgetUsd: 2 }, { ...item, dependsOn: [0] }) as [string,string];
  const { dotId } = s.run("user", { type: "dot.create", payload: { name: "新负责人", model: MODEL } }).result as { dotId: string };
  const replace = (revision: number) => CommandBody.parse({ type: "work_order.reassign",
    payload: { revision, workOrderId: id, item: { ...item, dotId } } });
  expect(s.try("user", replace(1))).toMatchObject({ ok: false });
  s.run("user", control(id, 1, "pause"));
  const { workOrderId } = s.run("user", replace(2)).result as { workOrderId: string };
  const next = s.get("workOrders", workOrderId);
  expect(next).toMatchObject({ dotId, budget: { costUsd: null }, managed: { replaces: id, history: [] } });
  expect(JSON.stringify(next)).not.toContain("旧单私密材料");
  expect(s.get("workOrders", id)).toMatchObject({ status: "canceled", managed: { supersededBy: workOrderId } });
  expect(s.get("workOrders", downstream).managed).toMatchObject({ revision: 2, dependsOn: [workOrderId] });
  expect(s.try("user", review(downstream, 2))).toMatchObject({ ok: false });
  s.run("user", review(workOrderId));
  expect(s.try("user", review(downstream, 1))).toMatchObject({ ok: false });
  s.run("user", review(downstream, 2));
  expect(goalSummary(s.state.find("workOrders", {}))).toMatchObject({ status: "completed", total: 2, completed: 2 });
});

it.each(["failed", "passed"] as const)("binds the verdict to the latest platform run (%s)", status => {
  const { s, project, projectId, open } = fixture();
  const { requestId } = s.run("user", { type: "command_config.propose", payload: {
    projectId, kind: "check", name: "audit", commandLine: "run audit", runOn: { readOnlyAgents: true },
  } }).result as { requestId: string };
  s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
  const id = open(project)[0]!;
  s.run("user", dispatch(id));
  const agentId = s.get("workOrders", id).managed!.agentId!;
  const turnId = boot(s, agentId).currentTurnId!;
  report(s, agentId);
  endTurn(s, agentId);
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
  s.succeed(s.one("check_run.execute"), {
    status, results: [{ commandConfigId: null, name: "audit", commandLine: "run audit", status,
      exitCode: status === "passed" ? 0 : 1, durationMs: 10, outputTail: "", outputFile: null }], artifacts: [], tree: "abc123",
  });
  if (status === "failed") {
    expect(s.try("user", review(id))).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.get("workOrders", id).status).toBe("working");
  } else {
    s.run("user", review(id));
    expect(s.get("workOrders", id).managed!.criteria[0]).toMatchObject({
      source: "owner", turnId, checkRunId: s.get("agentTurns", turnId).checkRunId, checkTree: "abc123",
    });
  }
});

it("rebinding the same project never revives an old Agent or its permission", () => {
  const { s, dotId, project, projectId, open } = fixture();
  const id = open(project)[0]!;
  s.run("user", dispatch(id));
  const agent = s.get("agents", s.get("workOrders", id).managed!.agentId!);
  expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeNull();
  for (const projectIds of [[], [projectId]]) {
    s.run("user", CommandBody.parse({ type: "dot.update", payload: { dotId, projectIds } }));
    expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeTruthy();
  }
  expect(s.get("agents", agent.id).archivePending || s.get("agents", agent.id).status === "archived").toBeTruthy();
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
});

it("routes a late Agent report only to its original order while another order is open", () => {
  const { s, project, item, dotId, open } = fixture();
  const [a, b] = open(project, item) as [string, string];
  s.run("user", dispatch(a));
  const execution = s.get("workOrders", a).managed!;
  const agentId = execution.agentId!;
  boot(s, agentId);
  s.run("user", { type: "dot.message.send", payload: { dotId, text: "第二单", managed: { workOrderId: b, revision: 1 } } });
  report(s, agentId);
  endTurn(s, agentId);
  const reports = s.state.find("deliveries", { dotId, kind: "agent_report" });
  expect(reports).toMatchObject([{ managed: { workOrderId: a }, sessionId: execution.executionSessionId, status: "delivered" }]);
  expect(s.state.find("deliveries", { dotId, status: ["pending", "held"] }).some(r => r.agentId === agentId)).toBe(false);
});

it("serializes chief previews with compaction and aborts interrupted previews without replay", () => {
  const { s, chief: dotId } = setupA();
  const old = s.get("dots", dotId).currentSessionId!;
  const preview = { dotId, purpose: "goal_preview", sessionId: "managed:preview:one", dotTurnId: "one" } as const;
  s.run("runtime", { type: "dot.turn.record", payload: { ...preview, phase: "start" } });
  const compact = { type: "dot.compact", payload: { dotId, trigger: "manual", resume: false } } as const;
  expect(s.try("user", compact)).toMatchObject({ ok: false, code: "conflict" });
  expect(s.try("user", { type: "dot.session.start_new", payload: { dotId } })).toMatchObject({ ok: false });
  expect(s.try("runtime", { type: "dot.turn.record", payload: {
    dotId, sessionId: old, dotTurnId: "other", phase: "start",
  } })).toMatchObject({ ok: false, code: "conflict" });
  s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
  expect(s.get("dotTurns", "one")).toMatchObject({ endedAt: s.now, errorKind: "aborted" });
  expect(s.get("dots", dotId)).toMatchObject({ currentSessionId: old, status: "idle" });
  expect(s.try("runtime", { type: "dot.turn.record", payload: { ...preview, phase: "end" } })).toMatchObject({ ok: false });
  s.run("user", compact);
  expect(s.try("runtime", { type: "dot.turn.record", payload: {
    ...preview, sessionId: "managed:preview:two", dotTurnId: "two", phase: "start",
  } })).toMatchObject({ ok: false, code: "invalid_state" });
});

it("rotating a model credential revokes its managed execution, leaving unrelated names alone", () => {
  const { s, dotId, project, open } = fixture();
  const putKey = (name: string) => s.run("user", { type: "secret.put", payload: { name, ciphertext: "ct", nonce: "n" } });
  putKey("account");
  s.run("user", { type: "dot.update", payload: { dotId, model: { ...s.get("dots", dotId).model!, apiKeySecret: "account" } } });
  const id = open(project)[0]!;
  s.run("user", dispatch(id));
  const agent = s.get("agents", s.get("workOrders", id).managed!.agentId!);
  putKey("other");
  expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeNull();
  putKey("account");
  expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeTruthy();
  expect(s.get("agents", agent.id).archivePending || s.get("agents", agent.id).status === "archived").toBeTruthy();
});
