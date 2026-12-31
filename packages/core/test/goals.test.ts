// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { CommandBody, goalReport, goalSummary } from "@opendots/contracts";
import { boot, endTurn, question, report, setup, spawn, worktree } from "./regress/helpers.ts";
import { createDot, setupA } from "./m2-a-helpers.ts";
import { legacyWork, managedAgentProblem } from "../src/index.ts";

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
it("blocks a pending approval and question after a dependency loses evidence, but still allows refusal and stop", () => {
  const { s, item, project, open } = fixture();
  const [a, b] = open(item, { ...project, dependsOn: [0] }) as [string, string];
  s.run("user", review(a));
  s.run("user", dispatch(b));
  const agentId = s.get("workOrders", b).managed!.agentId!;
  const turnId = boot(s, agentId).currentTurnId;
  const approval = "req:codex:b:1:1", answer = "req:codex:b:1:2";
  s.ingest(agentId, { type: "request.updated", turnId, request: question(approval, {
    kind: "agent_approval", nativeMethod: "item/commandExecution/requestApproval", isBlocking: true,
    options: [{ id: "accept", label: "批准" }, { id: "decline", label: "拒绝" }],
  }) });
  s.ingest(agentId, { type: "request.updated", turnId, request: question(answer) });
  const upstream = s.get("workOrders", a);
  const m = upstream.managed!;
  s.state.applyEvent({ type: "work_order.updated", payload: { ...upstream, managed: { ...m,
    criteria: m.criteria.map(c => ({ ...c, evidence: undefined, evidenceClearedAt: s.now })),
  } } });
  const reply = (requestId: string, optionId: string) => s.try("user", { type: "request.respond", payload: { requestId, by: "user", optionId } });
  expect(reply(approval, "accept")).toMatchObject({ ok: false, code: "forbidden" });
  expect(reply(answer, "decline")).toMatchObject({ ok: false, code: "forbidden" });
  expect(s.get("requests", approval).status).toBe("pending");
  expect(s.get("requests", answer).status).toBe("pending");
  expect(s.pending("agent.respond")).toHaveLength(0);
  expect(reply(approval, "decline")).toMatchObject({ ok: true });
  expect(s.one("agent.respond").body.payload).toMatchObject({ response: { kind: "decision", optionId: "decline" } });
  s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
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

it("T23 unscoped work needs a clean handover, never forwards message bodies or implicitly cancels old work", () => {
  const { s, dotId, rootWs, create, item } = fixture();
  const old = spawn(s, dotId, rootWs, { preset: "read_only" });
  boot(s, old.agentId);
  const waiting = legacyWork(s.state, dotId);
  expect(waiting).toContainEqual({ kind: "standalone", id: old.agentId, label: "普通会话的在途 Agent" });
  expect(JSON.stringify(waiting)).not.toContain("README");
  const origin = { dotId, sessionId: s.get("dots", dotId).currentSessionId };
  expect(s.try("user", CommandBody.parse({ type: "goal.create", payload: { title: "切换", items: [item], origin } })))
    .toMatchObject({ ok: false, code: "conflict" });
  expect(s.state.find("workOrders", {})).toHaveLength(0);
  const { workOrderIds } = s.run("user", create(item)).result as { workOrderIds: string[] };
  expect(s.try("user", { type: "dot.message.send", payload: { dotId, text: "继续", managed: {
    workOrderId: workOrderIds[0]!, revision: 1,
  } } })).toMatchObject({ ok: true });
  expect(s.get("agents", old.agentId).status).toBe("running");
});

it("T20 resolves a stale owner's pause against the same order, never a resume, future version or remote card", () => {
  const { s, item, open } = fixture();
  const id = open(item)[0]!;
  s.run("user", control(id, 1, "revise"));
  for (const source of ["bot", "console"]) {
    expect(s.try("user", control(id, 1, "pause"), "cmd:" + source + ":old:stop")).toMatchObject({ ok: false });
  }
  expect(s.try("user", control(id, 3, "pause"))).toMatchObject({ ok: false });
  expect(s.try("user", control(id, 1, "revise"))).toMatchObject({ ok: false });
  s.run("user", control(id, 1, "pause"));
  expect(s.get("workOrders", id).managed).toMatchObject({ paused: true, revision: 3 });
  expect(s.try("user", control(id, 2, "resume"))).toMatchObject({ ok: false });
});

it("T20 checks exact membership before a stale whole-goal pause and preserves optimistic concurrency for cancellation", () => {
  const { s, item, open } = fixture();
  const ids = open(item, item);
  const first = ids[0]!;
  const goalId = s.get("workOrders", first).managed!.goalId;
  const group = (action: string, keys = ids) => CommandBody.parse({ type: "goal.control", payload: {
    goalId, action, revisions: keys.map(workOrderId => ({ workOrderId, revision: 1 })),
  } });
  s.run("user", control(ids[1]!, 1, "revise"));
  expect(s.try("user", group("pause", [first, "wo_different"]))).toMatchObject({ ok: false });
  expect(s.try("user", group("cancel"))).toMatchObject({ ok: false });
  expect(s.try("user", group("pause"), "cmd:console:old:stop")).toMatchObject({ ok: false });
  expect(s.get("workOrders", first).managed?.paused).toBe(false);
  s.run("user", group("pause"));
  expect(ids.map(id => s.get("workOrders", id).managed?.paused)).toEqual([true, true]);
  expect(s.try("user", group("resume"))).toMatchObject({ ok: false });
});

it("T13/T15 keeps a lost receipt visible alongside an independent delivery", () => {
  const { s, item, open } = fixture();
  const ids = open(item, item);
  s.run("user", review(ids[0]!));
  const done = s.get("workOrders", ids[0]!);
  const other = s.get("workOrders", ids[1]!);
  const recovery = { turnId: "turn", effectId: "effect", detectedAt: other.createdAt };
  const pending = { ...other, managed: { ...other.managed!, paused: true, recovery } };
  const report = goalReport([done, pending])!;
  expect(report.state).toMatchObject({ status: "partial", completed: 1, unconfirmed: 1 });
  expect(report.rows[1]!.status).toContain("执行结果待核实");
  expect(goalSummary([done, other]).unconfirmed).toBe(0);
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

it("T23 refuses a handover to a specialist with a live ordinary Agent, preserving the paused order", () => {
  const { s, projectId, rootWs, item, open } = fixture();
  const id = open(item)[0]!;
  s.run("user", control(id, 1, "pause"));
  const dotId = createDot(s, { name: "有旧会话", projectIds: [projectId] });
  const old = spawn(s, dotId, rootWs, { preset: "read_only" });
  boot(s, old.agentId);
  const change = CommandBody.parse({ type: "work_order.reassign",
    payload: { revision: 2, workOrderId: id, item: { ...item, dotId } } });
  expect(s.try("user", change)).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("普通会话") });
  expect(s.get("workOrders", id).managed).toMatchObject({ revision: 2, paused: true });
  expect(s.get("workOrders", id).managed?.supersededBy).toBeUndefined();
  expect(s.get("agents", old.agentId).status).toBe("running");
  expect(s.state.find("workOrders", { dotId })).toHaveLength(0);
});

it("T39 rejects queued registrations for a newly paused Dot even without a conversation origin", () => {
  const { s, dotId, create, item } = fixture();
  const body = create(item);
  s.state.applyEvent({ type: "dot.updated", payload: { ...s.get("dots", dotId), status: "paused" } });
  for (const key of ["cmd:console:old", "cmd:bot:old", "local"]) {
    expect(s.try("user", body, key)).toMatchObject({ ok: false, code: "conflict" });
  }
  expect(s.state.find("workOrders", {})).toHaveLength(0);
});

it("replaces only paused work with a fresh order and moves dependency edges without handing off private records", () => {
  const { s, item, open } = fixture();
  const [id, downstream] = open({ ...item, description: "旧单私密材料", budgetUsd: 2 }, { ...item, dependsOn: [0] }) as [string,string];
  const dotId = createDot(s, { name: "新负责人", workflowPolicy: "ask_before_design_build" });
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

const accept = (workOrderId: string, dotId: string, revision = 1, generation = 1) =>
  CommandBody.parse({ type: "work_order.control", payload: { action: "accept", workOrderId, revision, dotId, generation } });
const reference = (workOrderId: string, revision = 1) => ({ workOrderId, revision, criterionId: "r" + revision + "-c1" });
const share = (workOrderId: string, dotId: string, source: ReturnType<typeof reference>) =>
  CommandBody.parse({ type: "work_order.control", payload: { action: "share", workOrderId, revision: 1,
    dotId, generation: 1, confirmed: true, summary: "仅披露此摘要", source } });

it("binds acceptance to the specialist, generation and upstream verdict without dispatching", () => {
  const { s, item, project, dotId, open } = fixture();
  const [a, b] = open(item, { ...project, dependsOn: [0] }) as [string, string];
  expect(s.try("user", accept(b, dotId))).toMatchObject({ ok: false });
  s.run("user", review(a));
  expect(s.try("user", accept(b, "another"))).toMatchObject({ ok: false });
  expect(s.try("user", accept(b, dotId, 1, 2))).toMatchObject({ ok: false });
  expect(s.try("dot", accept(b, dotId))).toMatchObject({ ok: false });
  s.run("user", accept(b, dotId));
  expect(s.get("workOrders", b).managed?.accepted).toMatchObject({
    revision: 1, dotId, via: "confirm", dependencies: [{ workOrderId: a, revision: 1, criterionIds: ["r1-c1"] }],
  });
  expect(s.try("user", accept(b, dotId))).toMatchObject({ ok: false });
  expect(s.state.find("agents", {})).toHaveLength(0);
  s.run("user", control(b, 1, "revise"));
  expect(s.get("workOrders", b).managed?.accepted).toBeUndefined();
  expect(s.get("workOrders", b).managed?.history[0]?.accepted?.dotId).toBe(dotId);
  expect(s.try("user", accept(b, dotId))).toMatchObject({ ok: false });
  s.run("user", accept(b, dotId, 2));
});

it("revoking an exact shared version invalidates dependent verdicts, never unrelated work", () => {
  const { s, item, dotId, open } = fixture();
  const [a, b, c, separate] = open({ ...item, description: "上游敏感原文" }, { ...item, dependsOn: [0] },
    { ...item, dependsOn: [1] }, item) as [string, string, string, string];
  expect(s.try("user", share(b, dotId, reference(a)))).toMatchObject({ ok: false });
  s.run("user", review(a));
  s.run("user", review(separate));
  expect(s.try("user", share(b, dotId, reference(separate)))).toMatchObject({ ok: false });
  expect(s.try("user", share(b, dotId, reference(a, 2)))).toMatchObject({ ok: false });
  s.run("user", share(b, dotId, reference(a)));
  const target = s.get("workOrders", b);
  expect(target.managed?.inputs).toMatchObject([{ ...reference(a), summary: "仅披露此摘要" }]);
  expect(JSON.stringify(target)).not.toContain("上游敏感原文");
  expect(s.try("user", review(b))).toMatchObject({ ok: false });
  s.run("user", review(b, 2));
  s.run("user", share(c, dotId, reference(b, 2)));
  s.run("user", review(c, 2));
  expect(goalSummary(s.state.find("workOrders", {})).completed).toBe(4);
  const revoke = CommandBody.parse({ type: "work_order.control", payload: { action: "revoke", workOrderId: b, revision: 2, source: reference(a) } });
  s.run("user", revoke);
  expect(s.try("user", revoke)).toMatchObject({ ok: false });
  for (const id of [b, c]) {
    const order = s.get("workOrders", id);
    expect(order).toMatchObject({ status: "working", result: null,
      managed: { revision: 3, paused: true, inputs: [], criteria: [{ status: "pending" }] } });
    expect(order.managed?.history.at(-1)?.criteria[0]?.status).toBe("passed");
    expect(order.managed?.blockedBy).toContain("撤销");
    expect(JSON.stringify(order)).not.toContain("仅披露此摘要");
    expect(s.try("user", control(id, 3, "resume"))).toMatchObject({ ok: false });
    expect(s.try("user", review(id, 2))).toMatchObject({ ok: false });
  }
  expect(goalSummary(s.state.find("workOrders", {}))).toMatchObject({ status: "blocked", completed: 2 });
  s.run("user", control(b, 3, "revise"));
  s.run("user", control(b, 4, "resume"));
  expect(s.get("workOrders", b).managed?.blockedBy).toBeUndefined();
});

it("cross-owner revocation stops the consumer and rebinding cannot restore its old authorization", () => {
  const { s, item, project, projectId, dotId, open } = fixture();
  const sourceDot = createDot(s, { name: "材料来源", projectIds: [projectId], workflowPolicy: "ask_before_design_build" });
  const [a, b] = open({ ...item, dotId: sourceDot, description: "内部凭据路径" }, { ...project, dependsOn: [0] }) as [string, string];
  s.run("user", review(a));
  s.run("user", share(b, dotId, reference(a)));
  s.run("user", dispatch(b, 2));
  const agent = s.get("agents", s.get("workOrders", b).managed!.agentId!);
  expect(JSON.stringify(agent)).toContain("仅披露此摘要");
  expect(JSON.stringify(agent)).not.toContain("内部凭据路径");
  expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeNull();
  for (const projectIds of [[], [projectId]]) {
    s.run("user", CommandBody.parse({ type: "dot.update", payload: { dotId: sourceDot, projectIds } }));
    expect(managedAgentProblem(s.state, agent, agent.createdAt)).toBeTruthy();
    expect(s.get("workOrders", b).managed).toMatchObject({ paused: true, inputs: [] });
  }
});

it.each(["before", "after"])("a different workspace HEAD observed %s review prevents using the old checkpoint", phase => {
  const { s, item, project, projectId, dotId, open } = fixture();
  // Only platform-managed worktrees produce checkpoint.commit on turn completion.
  const workspaceId = worktree(s, dotId, projectId);
  const source = { ...project, scope: { ...project.scope, workspaceId } };
  const [a, b, other] = open(source, { ...item, dependsOn: [0] }, { ...item, dependsOn: [0] }) as [string, string, string];
  s.run("user", { type: "work_order.dispatch", payload: { workOrderId: a, revision: 1, runtimeId: "rt:codex", preset: "workspace_write" } });
  const id = s.get("workOrders", a).managed!.agentId!;
  const requestId = s.get("agents", id).spawnApprovalRequestId;
  if (requestId) s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
  boot(s, id);
  report(s, id);
  endTurn(s, id);
  const commit = "a".repeat(40);
  s.succeed(s.one("checkpoint.commit"), { commit, skipped: null, head: commit, excludedLarge: [], excludedArtifacts: [] });
  if (phase === "before") {
    const { agentId } = spawn(s, dotId, workspaceId, { preset: "read_only" });
    boot(s, agentId);
    expect(s.get("workOrders", a).managed?.changedHead).toBe("c0ffee");
    expect(s.try("user", review(a))).toMatchObject({ ok: false });
    expect(s.try("user", share(b, dotId, reference(a)))).toMatchObject({ ok: false });
    expect(s.get("workOrders", a).status).toBe("working");
    return;
  }
  s.run("user", review(a));
  s.run("user", share(b, dotId, reference(a)));
  expect(s.get("workOrders", b).managed?.inputs?.[0]?.checkpointCommit).toBe(commit);
  s.run("user", review(b, 2));
  const { agentId } = spawn(s, dotId, workspaceId, { preset: "read_only" });
  boot(s, agentId); // This separate session reports HEAD c0ffee, different from the verified commit.
  expect(s.get("workOrders", a).managed?.changedHead).toBe("c0ffee");
  expect(s.get("workOrders", b).managed?.blockedBy).toContain("提交已变化");
  expect(s.get("workOrders", b).status).toBe("working");
  expect(s.get("workOrders", other).managed?.paused).toBe(false);
  expect(s.try("user", share(other, dotId, reference(a)))).toMatchObject({ ok: false });
});

it("keeps only version references on the superseded order without transferring its shared text", () => {
  const { s, item, dotId, open } = fixture();
  const [a, b] = open(item, { ...item, dependsOn: [0] }) as [string, string];
  s.run("user", review(a));
  s.run("user", share(b, dotId, reference(a)));
  s.run("user", control(b, 2, "pause"));
  const replacement = createDot(s, { name: "接手者", workflowPolicy: "ask_before_design_build" });
  const { workOrderId } = s.run("user", CommandBody.parse({ type: "work_order.reassign",
    payload: { workOrderId: b, revision: 3, item: { ...item, dotId: replacement } } })).result as { workOrderId: string };
  const old = s.get("workOrders", b);
  expect(old.managed?.history.at(-1)?.inputs).toMatchObject([reference(a)]);
  expect(JSON.stringify([old, s.get("workOrders", workOrderId)])).not.toContain("仅披露此摘要");
});

it("S3 a project check and a materials result have separate versions, handovers and delivery decisions", () => {
  const { s, item, project, open } = fixture();
  const research = createDot(s, { name: "资料校订" });
  const backup = createDot(s, { name: "资料接续" });
  const [code, notes] = open(project, { ...item, dotId: research, description: "内部说明勿转发" }) as [string, string];
  s.run("user", dispatch(code));
  const agent = s.get("workOrders", code).managed!.agentId!;
  boot(s, agent);
  s.run("user", control(notes, 1, "pause"));
  const moved = s.run("user", CommandBody.parse({ type: "work_order.reassign",
    payload: { revision: 2, workOrderId: notes, item: { ...item, dotId: backup } } })).result as { workOrderId: string };
  const replacement = moved.workOrderId;
  expect(JSON.stringify(s.get("workOrders", replacement))).not.toContain("内部说明勿转发");
  expect(s.try("user", review(notes, 2)).ok).toBe(false);
  s.run("user", control(replacement, 1, "revise"));
  expect(s.try("user", review(replacement, 1)).ok).toBe(false);
  report(s, agent); endTurn(s, agent);
  expect(s.get("workOrders", code).status).toBe("working");
  s.run("user", review(code));
  const reportNow = () => goalReport(s.state.find("workOrders", {}))!.state;
  expect(reportNow()).toMatchObject({ status: "partial", total: 2, completed: 1 });
  s.run("user", review(replacement, 2));
  expect(reportNow()).toMatchObject({ status: "completed", total: 2, completed: 2 });
  expect(s.state.find("agentTurns", {})).toHaveLength(1);
});
