// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { setup } from "./regress/helpers.ts";
import { recoveryEvidenceProblem } from "../src/recovery-evidence.ts";
import { goalCost } from "../src/goal-cost.ts";

function fixture() {
  const { s, dotId, projectId, rootWs } = setup();
  const { workOrderIds: [workOrderId] } = s.run("user", { type: "goal.create", payload: {
    title: "恢复", budgetUsd: 1, items: [{ title: "核对", dotId, description: "保留原尝试", criteria: ["原产物可核实"],
      scope: { kind: "project", projectId, workspaceId: rootWs } }],
  } }).result as { workOrderIds: [string] };
  s.run("user", { type: "work_order.dispatch", payload: { workOrderId, revision: 1,
    runtimeId: "rt:codex", preset: "read_only", reserveUsd: 0.6 } });
  const managed = () => s.get("workOrders", workOrderId).managed!;
  const agent = () => s.get("agents", managed().agentId!);
  if (agent().spawnApprovalRequestId) s.run("user", { type: "request.respond", payload: {
    requestId: agent().spawnApprovalRequestId!, by: "user", optionId: "approve" } });
  const effect = s.one("agent.start");
  const turnId = agent().currentTurnId!;
  const generation = agent().generation;
  const address = () => ({ workOrderId, revision: managed().revision });
  const confirm = (conclusion: { outcome: "not_sent" | "completed" | "stopped" | "unknown"; note: string;
    nativeTurnId?: string; residualEffects?: string; nextCheckAt?: string }) => ({ type: "work_order.control", payload: {
      ...address(), action: "confirm_recovery", turnId, effectId: effect.effectId, checked: true,
      expectedSeq: s.get("agentTurns", turnId).spend?.seq ?? null, conclusion,
    } } as const);
  return { s, workOrderId, managed, agent, effect, turnId, generation, address, confirm };
}

it("A43 waiting is internal, bounded, stoppable and is never replayed after restart", () => {
  const f = fixture(); const { s, effect, turnId, address, managed } = f;
  s.state.setEffectStatus(effect.effectId, "running", s.now);
  const record = { type: "work_order.control", payload: { ...address(), action: "record_recovery_wait",
    turnId, effectId: effect.effectId, wait: { turnId, effectId: effect.effectId, attempt: 1,
      nextAttemptAt: new Date(Date.parse(s.now) + 1000).toISOString(), expiresAt: new Date(Date.parse(s.now) + 60_000).toISOString() } } } as const;
  expect(s.try("user", record).ok).toBe(false);
  s.run("runtime", record);
  expect(managed().retryWait?.attempt).toBe(1);
  s.run("user", { type: "work_order.control", payload: { ...address(), action: "pause" } });
  expect(managed().retryWait).toBeUndefined();
  expect(managed().recovery?.confirmedAt).toBeUndefined();
  for (let n = 0; n < 2; n++) s.run("startup", { type: "runtime.reconcile", payload: { firstStart: false, startedAt: s.now } });
  expect(s.try("runtime", record).ok).toBe(false);
  expect(s.pending("agent.start")).toHaveLength(0);
  expect(s.pending("agent.send")).toHaveLength(0);
});

it("A43 stop keeps its own unsent receipt without unlocking the held attempt", () => {
  const { s, effect, turnId, address, managed } = fixture();
  s.state.setEffectStatus(effect.effectId, "running", s.now);
  s.run("user", { type: "work_order.control", payload: { ...address(), action: "pause" } });
  s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "agent.start",
    outcome: "cancelled", error: "stop", result: { failureKind: "managed_not_sent", message: "明确未发" } } });
  expect(managed().recovery).toMatchObject({ turnId, notSent: true });
  expect(managed().recovery?.confirmedAt).toBeUndefined();
  expect(s.get("agentTurns", turnId).spend).toMatchObject({ requests: 0, costUsd: 0, complete: true });
  expect(s.pending("agent.send")).toHaveLength(0);
});

it("S7 A44 only a legacy attempt can use owner review without native settlement evidence", () => {
  const { s, effect, turnId, workOrderId, managed, address } = fixture();
  s.fail(effect, "lost", { failureKind: "workflow_outcome_unknown", message: "lost" });
  for (const terminate of s.pending("process.terminate")) s.succeed(terminate, { terminated: [] });
  const confirm = { type: "work_order.control", payload: { ...address(), action: "confirm_recovery",
    checked: true, turnId, effectId: effect.effectId, expectedSeq: 0 } } as const;
  s.run("user", { type: "work_order.reconcile_cost", payload: { ...address(), turnId, expectedSeq: null,
    costUsd: 0.3, evidence: "已核对原轮次" } });
  expect(s.try("user", confirm).ok).toBe(false);
  const order = s.get("workOrders", workOrderId);
  const recovery = { turnId, effectId: effect.effectId, detectedAt: managed().recovery!.detectedAt };
  s.state.applyEvent({ type: "work_order.updated", payload: { ...order, managed: { ...managed(), recovery } } });
  expect(s.try("user", { ...confirm, payload: { ...confirm.payload, expectedSeq: 1 } }).ok).toBe(false);
  s.run("user", confirm);
  expect(managed().recovery?.confirmedAt).toBeTruthy();
  expect(managed().recovery?.conclusion).toBeUndefined();
  expect(s.pending("agent.start")).toHaveLength(0);
});

it("A44 zero-fee evidence comes only from an explicit unsent failure, never from a missing answer", () => {
  const f = fixture(); const { s, effect, turnId, managed, confirm } = f;
  s.fail(effect, "bounded wait exhausted", { failureKind: "managed_not_sent", message: "明确未发" });
  expect(managed().recovery?.notSent).toBe(true);
  expect(s.get("agentTurns", turnId).spend).toMatchObject({ requests: 0, costUsd: 0, complete: true, priceRef: "managed-not-sent" });
  expect(s.try("user", confirm({ outcome: "completed", nativeTurnId: "invented", note: "猜测" })).ok).toBe(false);
  for (const terminate of s.pending("process.terminate")) s.succeed(terminate, { terminated: [] });
  s.run("user", confirm({ outcome: "not_sent", note: "平台未发凭据与原执行器已核实" }));
  expect(managed().recovery?.confirmedAt).toBeTruthy();
  expect(s.pending("agent.start")).toHaveLength(0);
});

it("A44 each conclusion requires its own original evidence and retains writer checkpoints", () => {
  const f = fixture(); const { s, turnId, effect } = f;
  const turn = s.get("agentTurns", turnId);
  const recovery = { turnId, effectId: effect.effectId, detectedAt: s.now };
  expect(recoveryEvidenceProblem(turn, recovery, { outcome: "not_sent", note: "没收到回答" }, false)).toBeTruthy();
  expect(recoveryEvidenceProblem(turn, recovery, { outcome: "unknown", note: "原机器不可达", nextCheckAt: s.now }, false)).toBeNull();
  const native = { ...turn, nativeTurnId: "native-1", recoveryNative: {
    nativeTurnId: "native-1", status: "interrupted" as const, generation: 1, at: s.now } };
  expect(recoveryEvidenceProblem(native, recovery, { outcome: "completed", nativeTurnId: "native-1", note: "检查" }, false)).toBeTruthy();
  const stopped = { outcome: "stopped" as const, nativeTurnId: "native-1", note: "原生终止", residualEffects: "保留已写内容，补做另批" };
  expect(recoveryEvidenceProblem(native, recovery, stopped, false)).toBeNull();
  expect(recoveryEvidenceProblem(native, recovery, stopped, true)).toBeTruthy();
  expect(recoveryEvidenceProblem({ ...native, checkpointCommit: "head" }, recovery, { ...stopped, checkpointCommit: "head" }, true)).toBeNull();
  expect(recoveryEvidenceProblem({ ...native, recoveryNative: { ...native.recoveryNative, conflict: true } }, recovery, stopped, false)).toBeTruthy();
});

it("X07 one attempt survives stop, restart, late native result and late duplicate bill without replay or early release", () => {
  const f = fixture(); const { s, effect, turnId, generation, managed, agent, address, confirm, workOrderId } = f;
  const agentId = agent().id;
  s.run("runtime", { type: "process.started", payload: { processId: "original-process", ownerKind: "agent", ownerId: agentId,
    agentId, generation, pid: 12, startedAtOs: s.now, commandLine: "fake-native", container: "test", machineId: null } });
  s.fail(effect, "connection lost after possible send", { failureKind: "workflow_outcome_unknown", message: "回执未知" });
  s.run("user", { type: "work_order.control", payload: { ...address(), action: "pause" } });
  for (let n = 0; n < 2; n++) s.run("startup", { type: "runtime.reconcile", payload: { firstStart: false, startedAt: s.now } });
  expect(goalCost(s.state, s.get("workOrders", workOrderId)).reservedUsd).toBe(0.6);
  s.run("user", confirm({ outcome: "unknown", note: "执行机待核实，保留原占用", nextCheckAt: new Date(Date.parse(s.now) + 60_000).toISOString() }));
  expect(managed().recovery?.confirmedAt).toBeUndefined();
  s.run("adapter", { type: "agent.event.ingest", payload: { agentId, generation, seq: 900, at: s.now,
    event: { type: "turn.terminal", turnId, nativeTurnId: "late-native", status: "interrupted", failure: null } } });
  expect(s.get("agentTurns", turnId).recoveryNative?.nativeTurnId).toBe("late-native");
  const decision = { outcome: "stopped" as const, note: "原生终止与残余影响已核实", nativeTurnId: "late-native", residualEffects: "无新增操作，后续另批" };
  expect(s.try("user", confirm(decision)).ok).toBe(false);
  const bill = { type: "agent.spend.record", payload: { agentId, turnId, spend: {
    seq: 7, requests: 1, inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0,
    model: "original-model", costUsd: 0.2, source: "measured", priceRef: "original-bill", complete: true } } } as const;
  s.run("runtime", bill); s.run("runtime", bill);
  const ledger = goalCost(s.state, s.get("workOrders", workOrderId));
  expect(ledger.totalUsd).toBe(0.2);
  expect(ledger.reservedUsd).toBeCloseTo(0.4, 12);
  expect(s.try("user", confirm(decision)).ok).toBe(false);
  s.run("runtime", { type: "process.exited", payload: { processId: "original-process", exitCode: 0, terminateReason: "restart_cleanup" } });
  for (const terminate of s.pending("process.terminate")) s.succeed(terminate, { terminated: [] });
  for (const checkpoint of s.pending("checkpoint.commit")) s.succeed(checkpoint, { commit: null, head: "base1", skipped: null, excludedLarge: [], excludedArtifacts: [] });
  expect(goalCost(s.state, s.get("workOrders", workOrderId)).reservedUsd).toBeCloseTo(0.4, 12);
  s.run("user", confirm(decision));
  expect(goalCost(s.state, s.get("workOrders", workOrderId)).reservedUsd).toBe(0);
  expect(managed().recovery?.confirmedAt).toBeTruthy();
  expect(s.pending("agent.start")).toHaveLength(0); expect(s.pending("agent.send")).toHaveLength(0);
  expect(s.state.find("agentTurns", { workOrderId })).toHaveLength(1);
});
