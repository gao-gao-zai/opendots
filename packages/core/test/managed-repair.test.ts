// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { boot, endTurn, report, setup, worktree } from "./regress/helpers.ts";
import { createDot } from "./m2-a-helpers.ts";
import type { OrderDispatch } from "@opendots/contracts";

function fixture(named = true) {
  const { s, dotId, projectId } = setup();
  const workspaceId = worktree(s, dotId, projectId);
  const { requestId } = s.run("user", { type: "command_config.propose", payload: {
    projectId, kind: "check", name: "audit", commandLine: "run audit",
  } }).result as { requestId: string };
  s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
  const cfg = s.state.find("commandConfigs", { projectId, kind: "check", status: "approved" })[0]!;
  const { workOrderIds: [workOrderId] } = s.run("user", { type: "goal.create", payload: { title: "修复", items: [{
    title: "任务", dotId, description: "修正兼容问题", scope: { kind: "project", projectId, workspaceId }, budgetUsd: 1,
    criteria: ["检查通过"], criterionRules: named ? [{ checkName: "audit" }] : undefined,
  }] } }).result as { workOrderIds: [string] };
  const address = { workOrderId, revision: 1 };
  const repair = { checkId: cfg.id, checkVersion: cfg.updatedAt, expectedExit: 1, budgetUsd: 1, strategy: "compatibility" } as const;
  const dispatch = (opts: Partial<OrderDispatch> = {}) => ({ type: "work_order.dispatch", payload: {
    ...address, runtimeId: "rt:codex", preset: "workspace_write", repair, ...opts,
  } } as const);
  const managed = () => s.get("workOrders", workOrderId).managed!;
  const start = (enabled = true) => {
    s.run("user", dispatch(enabled ? {} : { repair: undefined }));
    const a = s.get("agents", managed().agentId!);
    if (a.spawnApprovalRequestId)
      s.run("user", { type: "request.respond", payload: { requestId: a.spawnApprovalRequestId, by: "user", optionId: "approve" } });
    boot(s, a.id);
  };
  const finish = (outcome: "passed" | "failed" | "timed_out", variant = "") => {
    const id = managed().agentId!;
    const turnId = s.get("agents", id).currentTurnId!;
    const commit = (managed().repairUsed ? "b" : "a").repeat(40);
    report(s, id);
    if (variant !== "unknown") s.run("runtime", { type: "agent.spend.record", payload: { agentId: id, turnId, spend: {
      seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0,
      model: "test", costUsd: variant === "spent" ? 1 : 0.1, source: "token_estimate", priceRef: "meter", complete: true,
    } } });
    endTurn(s, id);
    s.succeed(s.one("checkpoint.commit"), { commit, head: commit, skipped: null, excludedLarge: [], excludedArtifacts: [] });
    if (variant === "expired") s.advance(1_900_000);
    s.succeed(s.one("check_run.execute"), { status: outcome, results: [{ commandConfigId: cfg.id, name: cfg.name,
      commandLine: cfg.commandLine, status: outcome, exitCode: outcome === "passed" ? 0 : variant === "other" ? 2 : 1,
      durationMs: 20, outputTail: "不可信输出", outputFile: null }], artifacts: [],
      tree: variant === "dirty" ? null : "tree", headCommit: variant === "moved" ? "new" : commit });
    return turnId;
  };
  return { s, start, address, dispatch, managed, finish, repair, projectId };
}

it.each(["pending", "no_active_turn"])("a managed denial cannot turn undelivered steering into a paid round (%s)", mode => {
  const { s, start, managed } = fixture();
  start(false);
  const id = managed().agentId!;
  const turnId = s.get("agents", id).currentTurnId!;
  s.ingest(id, { type: "request.updated", turnId, request: {
    id: "req:native:review", kind: "agent_approval", status: "resolved", nativeMethod: "native/tool_review",
    nativeParams: { tool: "read_file" }, title: "读取", body: "读取文件", hasFullText: true,
    isBlocking: false, options: [], itemNativeId: null, grantsNetwork: false,
    nativeReview: { source: "native_codex", decision: "deny", reason: "超出范围" },
  } });
  const steer = s.one("agent.steer");
  if (mode === "no_active_turn") s.succeed(steer, { steerResult: "no_active_turn", outboxIds: [] });
  endTurn(s, id);
  const head = "a".repeat(40);
  s.succeed(s.one("checkpoint.commit"), { commit: head, head, skipped: null, excludedLarge: [], excludedArtifacts: [] });
  expect(s.get("requests", "req:native:review").autoReview?.status).toBe("denied");
  expect(s.get("agents", id)).toMatchObject({ turnCount: 1, outbox: [] });
  for (const kind of ["agent.steer", "agent.send", "agent.ensure_session", "agent.start"] as const)
    expect(s.pending(kind)).toHaveLength(0);
});

it("T13 a terminal event ahead of the missing start reply cannot certify unfinished platform checks", () => {
  const { s, dispatch, managed, address } = fixture(false);
  s.run("user", dispatch({ repair: undefined }));
  const a = s.get("agents", managed().agentId!);
  if (a.spawnApprovalRequestId)
    s.run("user", { type: "request.respond", payload: { requestId: a.spawnApprovalRequestId, by: "user", optionId: "approve" } });
  const effect = s.one("agent.start");
  const turnId = s.get("agents", a.id).currentTurnId!;
  s.state.setEffectStatus(effect.effectId, "running", s.now);
  s.ingest(a.id, { type: "turn.updated", turnId, status: "running", nativeTurnId: "t1" });
  report(s, a.id);
  endTurn(s, a.id);
  const checkpoint = s.one("checkpoint.commit");
  s.fail(effect, "timeout", { failureKind: "workflow_outcome_unknown", message: "lost reply" });
  expect(s.get("agentTurns", turnId)).toMatchObject({ finishLost: true, recoveryCheckpointEffectId: checkpoint.effectId });
  s.succeed(s.one("process.terminate"), { terminated: [] });
  const head = "a".repeat(40);
  s.succeed(checkpoint, { commit: head, head, skipped: null, excludedLarge: [], excludedArtifacts: [] });
  s.run("user", { type: "work_order.reconcile_cost", payload: { ...address, turnId, expectedSeq: null, costUsd: 0.3, evidence: "账单" } });
  s.run("user", { type: "work_order.control", payload: { ...address, action: "confirm_recovery",
    turnId, effectId: effect.effectId, checked: true, expectedSeq: 0,
    conclusion: { outcome: "completed", nativeTurnId: "t1", checkpointCommit: head, note: "已核实原生终态、检查点与原账单；原验收仍待办理" } } });
  expect(s.try("user", { type: "work_order.review", payload: { ...address, criterionId: "r1-c1", status: "passed", evidence: "报告完成" } }))
    .toMatchObject({ ok: false, message: expect.stringContaining("收尾未完成") });
});

it("T13 a restart with a claimed repair remembers the uncertain action across repeated reconciliation", () => {
  const { s, managed, start, finish } = fixture();
  start();
  finish("failed");
  const send = s.one("agent.send");
  Object.assign(send, { status: "running", attemptCount: 1 });
  for (let i = 0; i < 2; i++) {
    s.run("startup", { type: "runtime.reconcile", payload: { firstStart: false, startedAt: s.now } });
    expect(managed().recovery).toMatchObject({ turnId: managed().repair?.retryTurn, effectId: send.effectId });
    expect(s.pending("agent.send")).toHaveLength(0);
  }
});

it.each(["cancelled", "failed"])("T13 pausing while a native request is awaiting acknowledgement keeps its evidence (%s)", outcome => {
  const { s, address, dispatch, managed } = fixture();
  s.run("user", dispatch());
  const a = s.get("agents", managed().agentId!);
  if (a.spawnApprovalRequestId)
    s.run("user", { type: "request.respond", payload: { requestId: a.spawnApprovalRequestId, by: "user", optionId: "approve" } });
  const effect = s.one("agent.start");
  const turnId = s.get("agents", a.id).currentTurnId!;
  s.state.setEffectStatus(effect.effectId, "running", s.now);
  s.run("user", { type: "work_order.control", payload: { ...address, action: "pause" } });
  expect(managed()).toMatchObject({ paused: true, revision: 2, recovery: { turnId, effectId: effect.effectId } });
  expect(managed().repair).toBeUndefined();
  if (outcome === "failed") {
    s.fail(effect, "lost", { failureKind: "workflow_outcome_unknown", message: "lost" });
    expect(s.get("agents", a.id).status).toBe("stopping");
  }
  s.succeed(s.one("process.terminate"), { terminated: [] });
  const head = "a".repeat(40);
  s.succeed(s.one("checkpoint.commit"), { commit: head, head, skipped: null, excludedLarge: [], excludedArtifacts: [] });
  expect(s.get("agents", a.id).status).toBe("archived");
  const bound = { ...address, revision: 2 };
  s.run("user", { type: "work_order.reconcile_cost", payload: { ...bound, turnId, expectedSeq: null, costUsd: 0.3, evidence: "已核对" } });
  s.ingest(a.id, { type: "turn.terminal", turnId, nativeTurnId: "stopped-native", status: "interrupted", failure: null });
  const confirm = { type: "work_order.control", payload: { ...bound, action: "confirm_recovery",
    turnId, effectId: effect.effectId, checked: true, expectedSeq: 0,
    conclusion: { outcome: "stopped", nativeTurnId: "stopped-native", checkpointCommit: head,
      residualEffects: "检查点保留已产生内容，未完成项需另批", note: "核对原生终止、进程、检查点与账单" } } } as const;
  if (outcome === "cancelled") {
    expect(s.try("user", confirm).ok).toBe(false);
    s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "agent.start",
      outcome: "cancelled", result: null, error: "stopped" } });
    s.state.setEffectStatus(effect.effectId, "cancelled", s.now);
  }
  s.run("user", { type: "dot.update", payload: { dotId: a.dotId!, projectIds: [] } });
  const dotId = createDot(s, { name: "接替", model: { provider: "faux", modelId: "m" }, workflowPolicy: "ask_before_design_build",
    projectIds: [s.get("workspaces", a.workspaceId!).projectId] });
  const next = { type: "work_order.reassign" as const, payload: { ...bound, item: {
    dotId, title: "接替", description: "重新核对结果", scope: managed().scope, criteria: ["检查通过"],
  } } };
  expect(s.try("user", next).ok).toBe(false);
  s.run("user", confirm);
  expect(s.try("user", { type: "work_order.control", payload: { ...bound, action: "resume" } }).ok).toBe(false);
  s.run("user", next);
  expect(managed().supersededBy).toBeTruthy();
  expect(s.pending("agent.start")).toHaveLength(0);
});

it("T13 lost replies freeze the original turn until the owner reconciles it, without resending", () => {
  const { s, address, dispatch, managed } = fixture();
  s.run("user", dispatch());
  const a = s.get("agents", managed().agentId!);
  if (a.spawnApprovalRequestId)
    s.run("user", { type: "request.respond", payload: { requestId: a.spawnApprovalRequestId, by: "user", optionId: "approve" } });
  const effect = s.one("agent.start");
  const turnId = s.get("agents", a.id).currentTurnId!;
  s.fail(effect, "timeout", { failureKind: "workflow_outcome_unknown", message: "outcome unknown" });
  expect(managed().recovery).toMatchObject({ turnId, effectId: effect.effectId });
  expect(s.pending("process.terminate")).toHaveLength(1);
  const revise = { type: "work_order.control" as const, payload: { ...address, action: "revise" as const,
    description: "本人重新核对", criteria: ["检测"] } };
  expect(s.try("user", revise).ok).toBe(false);
  s.ingest(a.id, { type: "turn.terminal", turnId, nativeTurnId: "stopped-native", status: "interrupted", failure: null });
  const original = s.get("agentTurns", turnId);
  s.state.applyEvent({ type: "agent_turn.updated", payload: { ...original, checkpointCommit: "a".repeat(40) } });
  const confirm = { type: "work_order.control", payload: { ...address, action: "confirm_recovery",
    turnId, effectId: effect.effectId, checked: true, expectedSeq: 0,
    conclusion: { outcome: "stopped", nativeTurnId: "stopped-native", checkpointCommit: "a".repeat(40),
      residualEffects: "保留原检查点，无自动补做", note: "原生终止和平台检查点已回查" } } } as const;
  expect(s.try("user", confirm).ok).toBe(false);
  s.run("user", { type: "work_order.reconcile_cost", payload: { ...address, turnId, expectedSeq: null, costUsd: 0.3, evidence: "已核对" } });
  expect(s.try("user", { ...confirm, payload: { ...confirm.payload, effectId: "wrong" } }).ok).toBe(false);
  expect(s.try("user", { ...confirm, payload: { ...confirm.payload, expectedSeq: 1 } }).ok).toBe(false);
  s.run("user", confirm);
  expect(s.try("user", confirm).ok).toBe(false);
  s.run("user", revise);
  expect(managed().revision).toBe(2);
  expect(s.pending("agent.start")).toHaveLength(0);
  expect(s.pending("agent.send")).toHaveLength(0);
});

it.each(["disabled", "unknown", "expired", "dirty", "moved", "other", "timeout", "spent", "success"])("T12 does not repair %s", variant => {
  const { start, finish, s, managed } = fixture();
  start(variant !== "disabled");
  finish(variant === "success" ? "passed" : variant === "timeout" ? "timed_out" : "failed", variant);
  expect(s.pending("agent.send")).toHaveLength(0);
  expect(managed().repairUsed).toBeUndefined();
});
it.each([false, true])("T12 splitting a delivery into steps cannot grant another repair (used before handover: %s)", used => {
  const { s, address, projectId, start, finish, managed, dispatch } = fixture();
  const requirements = { description: "修正兼容问题", criteria: ["检查通过"], criterionRules: [{ checkName: "audit" }] };
  if (used) {
    start();
    finish("failed");
    s.succeed(s.one("agent.send"));
    s.ingest(managed().agentId!, { type: "turn.updated", turnId: managed().repair!.retryTurn!, nativeTurnId: "t1", status: "running" });
    finish("failed");
  }
  s.run("user", { type: "work_order.control", payload: { ...address, action: "pause" } });
  const dotId = createDot(s, { name: "接替", projectIds: [projectId] });
  const { workOrderId } = s.run("user", { type: "work_order.reassign", payload: { ...address, revision: 2,
    item: { ...requirements, dotId, title: "接替", scope: managed().scope, budgetUsd: 1 },
  } }).result as { workOrderId: string };
  const next = s.get("workOrders", workOrderId).managed!;
  expect(next).toMatchObject({ replaces: address.workOrderId, revision: 1 });
  expect(next.repairUsed).toBe(used ? true : undefined);
  expect(next.repair).toBeUndefined();
  const denied = { ok: false, code: "forbidden", message: expect.stringContaining("一次返工") };
  if (used) expect(s.try("user", dispatch({ workOrderId }))).toMatchObject(denied);
  s.run("user", { type: "work_order.control", payload: { workOrderId, revision: 1, action: "revise", ...requirements,
    steps: [{ title: "修正实现", kind: "execute", dependsOn: [] }, { title: "补测试", kind: "execute", dependsOn: [0] }],
  } });
  expect(s.get("workOrders", workOrderId).managed?.repairUsed).toBe(used ? true : undefined);
  expect(s.try("user", dispatch({ workOrderId, revision: 2, stepId: "s1" }))).toMatchObject(denied);
  expect(s.state.find("agents", { workOrderId })).toHaveLength(0);
  expect(s.pending("agent.send")).toHaveLength(0);
  s.run("user", { type: "work_order.control", payload: { workOrderId, revision: 2, action: "revise", ...requirements } });
  const single = dispatch({ workOrderId, revision: 3 });
  if (used) expect(s.try("user", single)).toMatchObject(denied);
  else {
    s.run("user", single);
    expect(s.get("workOrders", workOrderId).managed?.repair?.state).toBe("armed");
  }
});
it("rejects stale check identity, changed budget or read-only dispatch", () => {
  const { s, dispatch, repair } = fixture();
  for (const patch of [{ checkId: "other" }, { checkVersion: "old" }, { budgetUsd: 2 }])
    expect(s.try("user", dispatch({ repair: { ...repair, ...patch } })).ok).toBe(false);
  expect(s.try("user", dispatch({ preset: "read_only" })).ok).toBe(false);
  expect(s.pending("agent.start")).toHaveLength(0);
});
it.each(["passed", "failed", "restart"])("T12 consumes one attempt before sending and requires fresh proof (%s)", variant => {
  const { s, managed, address, start, finish, dispatch } = fixture();
  start();
  const first = finish("failed");
  const id = managed().agentId!;
  expect(managed().repair).toMatchObject({ state: "used", failedTurn: first });
  const send = s.one("agent.send");
  expect(send.body.payload).toMatchObject({ repair: true, turnId: managed().repair?.retryTurn });
  expect(JSON.stringify(send.body.payload)).not.toMatch(/不可信输出|run audit/);
  if (send.body.type !== "agent.send") throw new Error("expected repair turn");
  expect(JSON.parse(send.body.payload.text.split("\n").at(-1)!)).toEqual({
    checkName: "audit", required: [{ position: 1, title: "检查通过" }],
  });
  if (variant === "restart") {
    for (let n = 0; n < 2; n++)
      s.run("startup", { type: "runtime.reconcile", payload: { firstStart: false, startedAt: s.now } });
  } else {
    s.succeed(send);
    s.ingest(id, { type: "turn.updated", turnId: managed().repair!.retryTurn!, nativeTurnId: "t1", status: "running" });
    finish(variant === "passed" ? "passed" : "failed");
  }
  expect(managed().repairUsed).toBe(true);
  expect(s.pending("agent.send")).toHaveLength(0);
  const review = s.try("user", { type: "work_order.review", payload: { ...address, criterionId: "r1-c1", status: "passed", evidence: "本轮检查" } });
  expect(review.ok).toBe(variant === "passed");
  if (variant === "failed") {
    s.run("user", { type: "work_order.control", payload: { ...address, action: "revise", description: "重核对", criteria: ["检查通过"] } });
    expect(s.try("user", dispatch({ revision: 2 })).ok).toBe(false);
  }
});
