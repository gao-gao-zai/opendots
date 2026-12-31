// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import {
  CLIENT_COMMAND_SCOPE, COMMAND_ROUTES, CommandBody, GoalCreate,
  type CommandPayload,
} from "@opendots/contracts";
import { goalCost } from "../src/goal-cost.ts";
import { managedAgentProblem } from "../src/handlers/goals.ts";
import { builtinRuntime } from "../src/handlers/runtime-records.ts";
import { boot, setup } from "./regress/helpers.ts";

const planId = "00000000-0000-7000-8000-000000000101";
const loginGeneration = "00000000-0000-7000-8000-000000000102";
type Approval = CommandPayload<"goal.approve_plan">;
type Result = { goalId: string; workOrderIds: [string]; agentId: string };

function fixture() {
  const { s, dotId, projectId, rootWs } = setup();
  const runtime = builtinRuntime("rt:codex", s.now)!;
  runtime.defaultModel = "reader";
  runtime.status = { ...runtime.status, state: "ready", models: ["reader"], version: "s2-test", loginGeneration };
  s.state.applyEvent({ type: "runtime.updated", payload: runtime });
  const owner = { ...s.get("dots", dotId), charter: "核对当前授权项目的依赖与日志" };
  s.state.applyEvent({ type: "dot.updated", payload: owner });
  const goal = GoalCreate.parse({ title: "核对项目", items: [{ dotId, title: "只读盘点", description: "核对项目的依赖清单",
    scope: { kind: "project", projectId, workspaceId: rootWs }, criteria: ["列出已观察的版本与出处"] }],
    origin: { dotId, sessionId: owner.currentSessionId, resourceGeneration: owner.contextGeneration ?? 1, manualItems: [0] },
  });
  const payload: Approval = { planId, version: "a".repeat(64), index: 0, expires: Date.parse(s.now) + 60_000,
    goal, dispatch: { runtimeId: runtime.id,
      runtimeVersion: { accountId: runtime.accountId, updatedAt: runtime.updatedAt, defaultModel: "reader" } },
    fingerprint: "b".repeat(64),
  };
  const command = (patch: Partial<Approval> = {}) => CommandBody.parse({ type: "goal.approve_plan", payload: { ...payload, ...patch } });
  const commandId = `cmd:plan:${planId}:0`;
  const approve = (patch: Partial<Approval> = {}) => s.run("user", command(patch), commandId).result as Result;
  return { s, dotId, projectId, rootWs, owner, runtime, payload, command, commandId, approve };
}

it("S2 registers, accepts, reserves and starts one approved read-only action in one decision", () => {
  const { s, runtime, payload, approve } = fixture();
  const { goalId, workOrderIds: [id], agentId, ...receipt } = approve({
    goal: { ...payload.goal, budgetUsd: 1, items: [{ ...payload.goal.items[0]!, budgetUsd: 1 }] },
    dispatch: { ...payload.dispatch, reserveUsd: 0.25 },
  }) as Result & { planId: string; index: number; version: string; fingerprint: string };
  expect(receipt).toEqual({ planId, index: 0, version: payload.version, fingerprint: payload.fingerprint });
  const order = s.get("workOrders", id);
  expect(order.managed).toMatchObject({ goalId, agentId, members: [id], revision: 1,
    accepted: { revision: 1, via: "dispatch" },
    planApproval: { planId, version: payload.version, expires: payload.expires, runtimeId: runtime.id,
      runtimeVersion: { ...payload.dispatch.runtimeVersion, loginGeneration } },
  });
  expect(order.managed?.originPermits).toBeUndefined();
  expect(s.get("agents", agentId)).toMatchObject({ runtimeId: runtime.id, preset: "read_only", model: "reader",
    network: false, effectiveNetwork: false, managedReserveUsd: 0.25 });
  expect(s.state.find("agents", { workOrderId: id })).toHaveLength(1);
  expect(s.pending("agent.start")).toHaveLength(1);
  expect(managedAgentProblem(s.state, s.get("agents", agentId), s.now)).toBeNull();
});

it("S2 permits an explicitly chosen subscription path without inventing a hard dollar cap", () => {
  const { s, approve } = fixture();
  const { workOrderIds: [id], agentId } = approve();
  expect(s.get("workOrders", id).budget.costUsd).toBeNull();
  expect(s.get("agents", agentId).managedReserveUsd).toBeUndefined();
  expect(s.pending("agent.start")).toHaveLength(1);
});

it("S2 rolls the whole registration back if the original dispatch budget or runtime version check fails", () => {
  for (const kind of ["hard_cap", "missing_reserve", "reserve_exceeded", "account", "model", "version"] as const) {
    const { s, payload, command, commandId } = fixture();
    const dispatch = { ...payload.dispatch, runtimeVersion: { ...payload.dispatch.runtimeVersion } };
    let goal = payload.goal;
    if (kind === "hard_cap") goal = { ...goal, budgetUsd: 1, strictBudget: true };
    if (kind === "missing_reserve" || kind === "reserve_exceeded") goal = { ...goal, budgetUsd: 1 };
    if (kind === "reserve_exceeded") dispatch.reserveUsd = 2;
    if (kind === "account") dispatch.runtimeVersion.accountId = "other-account";
    if (kind === "model") dispatch.runtimeVersion.defaultModel = "other-model";
    if (kind === "version") dispatch.runtimeVersion.updatedAt = "old-version";
    expect(s.try("user", command({ goal, dispatch }), commandId)).toMatchObject({ ok: false });
    expect(s.state.find("workOrders", {})).toHaveLength(0);
    expect(s.state.find("agents", {})).toHaveLength(0);
    expect(s.pending("agent.start")).toHaveLength(0);
    expect(s.state.find("requests", { kind: "spawn_approval" })).toHaveLength(0);
  }
});

it("S2 refuses public, remote and non-owner command entry and cannot reuse old preview grants", () => {
  const { s, command, commandId, payload, owner } = fixture();
  expect(COMMAND_ROUTES.some(route => route.command === "goal.approve_plan")).toBe(false);
  expect(CLIENT_COMMAND_SCOPE["goal.approve_plan"]).toBeUndefined();
  for (const actor of ["dot", "mcp", "runtime", "client"] as const)
    expect(s.try(actor, command(), commandId)).toMatchObject({ ok: false, code: "forbidden" });
  for (const id of ["cmd:bot:old:approval", "cmd:console:old:approval", "cmd:test:owner", `cmd:plan:${planId}:1`])
    expect(s.try("user", command(), id)).toMatchObject({ ok: false, code: "forbidden" });
  for (const goal of [
    { ...payload.goal, routing: { kind: "preview_read_only" as const, fingerprint: "c".repeat(64) } },
    { ...payload.goal, origin: { dotId: owner.id, sessionId: owner.currentSessionId,
      remotePlan: { channel: "console" as const, generation: 1, confirmed: true as const } } },
    { ...payload.goal, origin: { dotId: owner.id, sessionId: owner.currentSessionId,
      resourceGeneration: (owner.contextGeneration ?? 1) + 1 } },
  ]) expect(s.try("user", command({ goal }), commandId)).toMatchObject({ ok: false });
  expect(s.state.find("workOrders", {})).toHaveLength(0);
});

it("S2 refuses expanded scopes, extra steps and non-enforceable read-only executors without creating an approval", () => {
  const { s, payload, command, commandId, runtime } = fixture();
  const item = payload.goal.items[0]!;
  for (const itemPatch of [
    { scope: { kind: "host" as const, machineId: null } },
    { scope: { kind: "materials" as const } },
    { scope: { kind: "project" as const, projectId: "different", workspaceId: "different" } },
    { scope: { kind: "project" as const, projectId: item.scope.kind === "project" ? item.scope.projectId : "invalid" } },
    { allowMerge: true }, { steps: [{ title: "写入", kind: "execute" as const, dependsOn: [] }] },
    { dependsOn: [0] }, { criterionRules: [{ checkName: "test" }] },
  ]) expect(s.try("user", command({ goal: { ...payload.goal, items: [{ ...item, ...itemPatch }] } }), commandId)).toMatchObject({ ok: false });
  expect(s.try("user", command({ goal: { ...payload.goal, items: [item, item] } }), commandId)).toMatchObject({ ok: false });
  s.state.applyEvent({ type: "runtime.updated", payload: { ...runtime, kind: "claude" } });
  expect(s.try("user", command(), commandId)).toMatchObject({ ok: false, code: "forbidden" });
  expect(s.state.find("workOrders", {})).toHaveLength(0);
  expect(s.state.find("requests", { kind: "spawn_approval" })).toHaveLength(0);
});

it("S2 binds the action index to its stable command ID while permitting another separately approved item", () => {
  const { s, command, commandId, approve } = fixture();
  approve();
  expect(s.try("user", command({ index: 1 }), commandId)).toMatchObject({ ok: false, code: "forbidden" });
  // Exact repeats and altered bodies under one ID belong to the protected bus receipt
  // tests: CoreSim deliberately has no receipt cache and must not stand in for it.
  s.run("user", command({ index: 1 }), `cmd:plan:${planId}:1`);
  expect(s.state.find("workOrders", {})).toHaveLength(2);
  expect(s.state.find("agents", {})).toHaveLength(2);
  expect(s.pending("agent.start")).toHaveLength(2);
});

it("S2 rechecks expiration, current grants, login and actual directory identity before the first native call", () => {
  for (const kind of ["expiry", "grant", "login", "path", "isolation", "runtime_disabled", "account_limited"] as const) {
    const { s, approve, runtime, owner, rootWs } = fixture();
    const { agentId } = approve();
    if (kind === "expiry") s.advance(60_000);
    if (kind === "grant") s.state.applyEvent({ type: "dot.updated", payload: { ...owner, projectIds: [] } });
    if (kind === "login") s.state.applyEvent({ type: "runtime.updated", payload: { ...runtime,
      status: { ...runtime.status, loginGeneration: "00000000-0000-7000-8000-000000000103" } } });
    if (kind === "path") s.state.applyEvent({ type: "workspace.updated", payload: { ...s.get("workspaces", rootWs), path: "/another-project" } });
    if (kind === "isolation") s.state.applyEvent({ type: "runtime.updated", payload: { ...runtime, kind: "claude" } });
    if (kind === "runtime_disabled") s.state.applyEvent({ type: "runtime.updated", payload: { ...runtime, enabled: false } });
    if (kind === "account_limited") {
      const account = s.get("accounts", runtime.accountId);
      s.state.applyEvent({ type: "account.updated", payload: { ...account, limitedUntil: new Date(Date.parse(s.now) + 600_000).toISOString() } });
    }
    expect(managedAgentProblem(s.state, s.get("agents", agentId), s.now)).toBeTruthy();
  }
});

it("S2 keeps an expired queued action unsent and permits explicit stop and revision without inheriting approval", () => {
  const { s, approve, rootWs } = fixture();
  s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
  s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "占用名额", brief: "只读等待", preset: "read_only" } });
  const { agentId, workOrderIds: [id] } = approve();
  expect(s.get("agents", agentId).status).toBe("queued");
  s.advance(60_000);
  s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
  expect(s.pending("agent.start", e => "agentId" in e.body.payload && e.body.payload.agentId === agentId)).toHaveLength(0);
  expect(s.get("agents", agentId)).toMatchObject({ status: "queued", queuedReason: "workflow_stage" });
  s.run("user", { type: "work_order.control", payload: { workOrderId: id, revision: 1, action: "pause" } });
  expect(s.get("workOrders", id).managed?.paused).toBe(true);
  s.run("user", { type: "work_order.control", payload: { workOrderId: id, revision: 2, action: "revise",
    description: "重新核对范围", criteria: ["重新列出依据"] } });
  expect(s.get("workOrders", id).managed?.planApproval).toBeUndefined();
});

it("S2 expiry does not erase a confirmed native call or block its explicit cancellation", () => {
  const { s, approve } = fixture();
  const { agentId, workOrderIds: [id] } = approve();
  boot(s, agentId);
  const turnId = s.get("agents", agentId).currentTurnId;
  s.advance(60_000);
  expect(managedAgentProblem(s.state, s.get("agents", agentId), s.now)).toBeNull();
  s.run("user", { type: "work_order.control", payload: { workOrderId: id, revision: 1, action: "cancel",
    revisions: [{ workOrderId: id, revision: 1 }] } });
  expect(s.get("workOrders", id).status).toBe("canceled");
  expect(s.get("agents", agentId).currentTurnId).toBe(turnId);
  expect(s.pending("agent.start")).toHaveLength(0);
});

it.each(["plan_not_sent", "config_mismatch", "workflow_outcome_unknown"] as const)(
  "S2 only releases a soft reservation for proven zero requests, including after restart (%s)", failureKind => {
    const { s, approve, payload } = fixture();
    const { workOrderIds: [id], agentId } = approve({
      goal: { ...payload.goal, budgetUsd: 1, items: [{ ...payload.goal.items[0]!, budgetUsd: 1 }] },
      dispatch: { ...payload.dispatch, reserveUsd: 0.25 },
    });
    const ledger = () => goalCost(s.state, s.get("workOrders", id));
    const turnId = s.get("agents", agentId).currentTurnId!;
    expect(ledger()).toMatchObject({ reservedUsd: 0.25 });
    s.fail(s.one("agent.start"), "failed", { failureKind, message: "未发送" });
    const expected = failureKind === "plan_not_sent" ? { reservedUsd: 0, unresolved: 0 } : { reservedUsd: 0.25, unresolved: 1 };
    expect(ledger()).toMatchObject(expected);
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
    expect(ledger()).toMatchObject(expected);
    if (failureKind !== "plan_not_sent") return;
    const spend = { ...s.get("agentTurns", turnId).spend!, seq: 1, requests: 1, priceRef: "late", costUsd: 0.1 };
    s.run("runtime", { type: "agent.spend.record", payload: { agentId, turnId, spend } });
    expect(ledger()).toMatchObject({ totalUsd: 0.1, reservedUsd: 0, unresolved: 0 });
  },
);

it("S2 a lost start receipt keeps recovery authoritative after expiry and restart, never replays the plan", () => {
  const { s, approve, command, commandId } = fixture();
  const { agentId, workOrderIds: [id] } = approve();
  const start = s.one("agent.start");
  s.fail(start, "回执丢失", { failureKind: "workflow_outcome_unknown", message: "原请求可能已经执行" });
  const recovery = s.get("workOrders", id).managed?.recovery;
  expect(recovery).toMatchObject({ effectId: start.effectId });
  s.advance(60_000);
  expect(managedAgentProblem(s.state, s.get("agents", agentId), s.now)).toContain("待本人核实");
  s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
  expect(s.get("workOrders", id).managed?.recovery).toEqual(recovery);
  expect(s.try("user", command(), commandId)).toMatchObject({ ok: false });
  expect(s.try("user", { type: "work_order.dispatch", payload: { workOrderId: id, revision: 1,
    runtimeId: "rt:codex", preset: "read_only" } })).toMatchObject({ ok: false });
  expect(s.state.find("agents", { workOrderId: id })).toHaveLength(1);
  expect(s.pending("agent.start")).toHaveLength(0);
});
