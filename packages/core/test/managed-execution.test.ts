// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { goalCost, hostEffectWriteBlockers, legacyView, managedSources, mergeProblem, MemoryState, localDayRange, dotCostOnDay } from "../src/index.ts";
import { boot, endTurn, report, setup, worktree } from "./regress/helpers.ts";

function fixture(strictBudget = false) {
  const { s, projectId, rootWs, dotId } = setup();
  const item = { title: "审查", dotId, description: "核对结果", criteria: ["通过"],
    scope: { kind: "project" as const, projectId, workspaceId: rootWs } };
  const { workOrderIds: [a, b] } = s.run("user", { type: "goal.create", payload: {
    title: "共享预算", budgetUsd: 1, strictBudget, items: [item, item],
  } }).result as { workOrderIds: [string, string] };
  const dispatch = (workOrderId: string, reserveUsd?: number) => ({ type: "work_order.dispatch",
    payload: { workOrderId, revision: 1, runtimeId: "rt:codex", preset: "read_only", reserveUsd } } as const);
  return { s, a, b, dispatch, ledger: () => goalCost(s.state, s.get("workOrders", a)) };
}

it("strict and missing reservations fail before creating an agent", () => {
  for (const strict of [true, false]) {
    const { s, a, dispatch } = fixture(strict);
    expect(s.try("user", dispatch(a, strict ? 0.1 : undefined))).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(s.state.find("agents", {})).toHaveLength(0);
  }
});

it("T14 rounding tolerance does not authorize a second reservation on a fully reserved goal", () => {
  const { s, a, b, dispatch, ledger } = fixture();
  s.run("user", dispatch(a, 1));
  expect(ledger().reservedUsd).toBe(1);
  const id = s.get("workOrders", a).managed!.agentId!;
  for (const amount of [1e-10, Number.EPSILON]) {
    expect(s.try("user", dispatch(b, amount))).toMatchObject({ ok: false, code: "limit_exceeded" });
  }
  expect(s.state.find("agents", {})).toHaveLength(1);
  expect(boot(s, id).status).toBe("running");
});

it("holds a shared reservation through missing receipts and replaces a manual bill with newer cumulative spend", () => {
  const { s, a, b, dispatch, ledger } = fixture();
  s.run("user", dispatch(a, 0.65));
  expect(ledger().reservedUsd).toBe(0.65);
  expect(s.try("user", dispatch(b, 0.4))).toMatchObject({ ok: false, code: "limit_exceeded" });
  const id = s.get("workOrders", a).managed!.agentId!;
  const turnId = boot(s, id).currentTurnId!;
  report(s, id);
  endTurn(s, id);
  expect(ledger()).toMatchObject({ totalUsd: 0, reservedUsd: 0.65, unresolved: 1 });
  expect(s.try("user", dispatch(b, 0.1))).toMatchObject({ ok: false });
  const day = localDayRange(Date.parse(s.now));
  s.advance(3 * 86400_000);
  for (let n = 0; n < 2; n++) {
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
    expect(ledger()).toMatchObject({ totalUsd: 0, reservedUsd: 0.65, unresolved: 1 });
  }
  const bill = { type: "work_order.reconcile_cost", payload: {
    workOrderId: a, revision: 1, turnId, expectedSeq: null, costUsd: 0.2, evidence: "账单 #7",
  } } as const;
  expect(s.try("user", { ...bill, payload: { ...bill.payload, workOrderId: b } })).toMatchObject({ ok: false });
  s.run("user", bill);
  expect(s.try("user", bill)).toMatchObject({ ok: false });
  expect(ledger()).toMatchObject({ totalUsd: 0.2, reservedUsd: 0, unresolved: 0 });
  const spend = { ...s.get("agentTurns", turnId).spend!, seq: 1, costUsd: 0.4 };
  for (let n = 0; n < 2; n++) s.run("runtime", { type: "agent.spend.record", payload: { agentId: id, turnId, spend } });
  expect(ledger().totalUsd).toBe(0.4);
  const owner = s.get("workOrders", a).dotId;
  expect(dotCostOnDay(s.state, owner, day)).toBe(0.4);
  expect(dotCostOnDay(s.state, owner, localDayRange(Date.parse(s.now)))).toBe(0);
  const rebuilt = new MemoryState();
  for (const entry of s.state.log) rebuilt.applyEvent(JSON.parse(JSON.stringify(entry.body)), entry.commandId);
  expect(goalCost(rebuilt, rebuilt.get("workOrders", a)!)).toEqual(ledger());
  expect(s.get("agentTurns", turnId).costReview?.costUsd).toBe(0.2);
  expect(s.try("user", dispatch(b, 0.61))).toMatchObject({ ok: false });
  s.run("user", dispatch(b, 0.6));
  expect(ledger().reservedUsd).toBe(0.6);
});

function runningWriter() {
  const { s, projectId, dotId } = setup();
  const workspaceId = worktree(s, dotId, projectId, "opendots/managed");
  const { goalId, workOrderIds: [workOrderId] } = s.run("user", { type: "goal.create", payload: {
    title: "开发", items: [{ dotId, title: "提交", description: "修复", criteria: ["通过"],
      scope: { kind: "project", projectId, workspaceId } }],
  } }).result as { goalId: string; workOrderIds: [string] };
  const address = { workOrderId, revision: 1 };
  s.run("user", { type: "work_order.dispatch", payload: { ...address, runtimeId: "rt:codex", preset: "workspace_write" } });
  const agentId = s.get("workOrders", workOrderId).managed!.agentId!;
  const approval = s.get("agents", agentId).spawnApprovalRequestId;
  if (approval) s.run("user", { type: "request.respond", payload: { requestId: approval, by: "user", optionId: "approve" } });
  const { currentTurnId, startCommit, generation } = boot(s, agentId);
  const clean = { commit: null, skipped: "no_changes" as const, head: startCommit, excludedLarge: [], excludedArtifacts: [] };
  const merge = (sourceBranch: string) => s.try("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch } });
  const register = () => {
    const processId = "prc_writer";
    s.run("process", { type: "process.started", payload: { processId, agentId, ownerKind: "agent", ownerId: agentId,
      generation, pid: 1, startedAtOs: "x", commandLine: "codex", container: "c" } });
    return processId;
  };
  return { s, agentId, turnId: currentTurnId!, projectId, workspaceId, goalId, address, clean, merge, register };
}

function stopWriter(action: "pause" | "cancel") {
  const writer = runningWriter();
  const { s, turnId, projectId, goalId, address } = writer;
  s.run("user", { type: "goal.control", payload: { goalId, revisions: [address], action } });
  s.succeed(s.one("process.terminate"), { terminated: [] });
  const checkpoint = s.one("checkpoint.commit");
  expect(checkpoint.body.payload).toMatchObject({ marker: "stop", turnId });
  expect(managedSources(s.state, projectId).unresolved).toBe(true);
  return { ...writer, checkpoint };
}

it.each(["interrupt", "restart", "exit"] as const)("accepts the current clean checkpoint after %s", reason => {
  const { s, agentId, turnId, projectId, clean, register, merge } = runningWriter();
  const processId = register();
  if (reason === "interrupt") {
    s.run("user", { type: "agent.interrupt", payload: { agentId } });
    s.succeed(s.one("agent.interrupt"));
    endTurn(s, agentId, "interrupted");
    expect(s.get("agents", agentId)).toMatchObject({ status: "finishing", sessionLoaded: true });
  } else if (reason === "restart") {
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, cleanedProcessIds: [processId] } });
  } else {
    s.run("process", { type: "process.exited", payload: { processId, exitCode: 1 } });
  }
  const checkpoint = s.one("checkpoint.commit");
  expect(checkpoint.body.payload).toMatchObject({ marker: reason === "interrupt" ? "turn" : "stop", turnId });
  expect(managedSources(s.state, projectId).unresolved).toBe(true);
  expect(hostEffectWriteBlockers(s.state, checkpoint)).toEqual([]);
  s.succeed(checkpoint, clean);
  expect(s.get("agentTurns", turnId)).toMatchObject({ status: reason === "exit" ? "failed" : "interrupted", checkpointUnchangedHead: clean.head });
  expect(s.get("agentTurns", turnId).recoveryCheckpointEffectId).toBeUndefined();
  expect(managedSources(s.state, projectId).unresolved).toBe(false);
  expect(merge("opendots/unrelated")).toMatchObject({ ok: true });
});

it.each(["live", "abandoned", "stale"] as const)("refuses an unverified recovery checkpoint (%s)", reason => {
  const { s, turnId, projectId, clean, register } = runningWriter();
  const processId = register();
  s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
  const checkpoint = s.one("checkpoint.commit");
  expect(hostEffectWriteBlockers(s.state, checkpoint)).toContain(`process:${processId}`);
  if (reason !== "live") {
    s.run("process", { type: "process.exited", payload: { processId, exitCode: null, terminateReason: "restart_cleanup" } });
    if (reason === "abandoned") s.state.applyEvent({ type: "process.updated", payload: { ...s.get("processes", processId), abandoned: true } });
    if (reason === "stale") s.state.applyEvent({ type: "agent_turn.updated", payload: { ...s.get("agentTurns", turnId), recoveryCheckpointEffectId: "other" } });
  }
  s.succeed(checkpoint, clean);
  expect(s.get("agentTurns", turnId).checkpointUnchangedHead).toBeUndefined();
  expect(managedSources(s.state, projectId).unresolved).toBe(true);
});

it.each(["pause", "cancel"] as const)("releases unrelated merges after a verified clean %s, including after removal and replay", action => {
  const { s, agentId, turnId, projectId, workspaceId, checkpoint, clean, merge } = stopWriter(action);
  s.succeed(checkpoint, clean);
  expect(s.get("agents", agentId).status).toBe("archived");
  expect(s.get("agentTurns", turnId)).toMatchObject({ status: "interrupted", checkpointUnchangedHead: "c0ffee", checkpointCommit: null });
  s.run("user", { type: "workspace.remove", payload: { workspaceId } });
  s.succeed(s.one("workspace.remove"));
  const rebuilt = new MemoryState();
  for (const entry of s.state.log) rebuilt.applyEvent(JSON.parse(JSON.stringify(entry.body)), entry.commandId);
  expect(managedSources(rebuilt, projectId)).toMatchObject({ unresolved: false, checkpoints: [] });
  const legacyTurn = { ...rebuilt.get("agentTurns", turnId)! };
  delete legacyTurn.checkpointUnchangedHead;
  rebuilt.applyEvent({ type: "agent_turn.updated", payload: legacyTurn });
  expect(managedSources(rebuilt, projectId).unresolved).toBe(true);
  expect(merge("opendots/managed")).toMatchObject({ ok: false, code: "forbidden" });
  expect(merge("opendots/unrelated")).toMatchObject({ ok: true });
});

it.each(["failure", "moved", "missing", "excluded", "skipped"])("retains protection for an uncertain stopped writer (%s)", reason => {
  const { s, projectId, checkpoint, clean, merge } = stopWriter("pause");
  if (reason === "failure") s.fail(checkpoint, "git failed");
  else s.succeed(checkpoint, { ...clean,
    skipped: reason === "skipped" ? "not_platform_worktree" : "no_changes",
    head: reason === "moved" ? "deadbeef" : reason === "missing" ? null : clean.head,
    excludedLarge: reason === "excluded" ? ["large.bin"] : [],
  });
  expect(managedSources(s.state, projectId).unresolved).toBe(true);
  expect(merge("opendots/unrelated")).toMatchObject({ ok: false, code: "forbidden" });
});

it("approves only the reviewed writer turns in this revision and still runs the merge check with a conditional N/A", () => {
  const { s, projectId, dotId } = setup();
  const sourceBranch = "opendots/two-writers";
  const workspaceId = worktree(s, dotId, projectId, sourceBranch);
  const { requestId } = s.run("user", { type: "command_config.propose", payload: {
    projectId, kind: "check", name: "test", commandLine: "pnpm test", runOn: { afterReport: false, beforeMerge: true },
  } }).result as { requestId: string };
  s.run("user", { type: "request.respond", payload: { requestId, optionId: "approve", by: "user" } });
  const { workOrderIds: [workOrderId] } = s.run("user", { type: "goal.create", payload: {
    title: "开发", items: [{ dotId, title: "提交", description: "修复", criteria: ["核对提交", "更新迁移脚本"],
      criterionRules: [{}, { applicableWhen: "数据库表发生变化" }], allowMerge: true,
      steps: [{ title: "实现", kind: "execute", dependsOn: [] }, { title: "补测试", kind: "execute", dependsOn: [0] }],
      scope: { kind: "project", projectId, workspaceId } }],
  } }).result as { workOrderIds: [string] };
  const address = { workOrderId, revision: 1 };
  const write = (stepId: string, base: string, checkpointCommit: string) => {
    s.run("user", { type: "work_order.dispatch", payload: { ...address, stepId, runtimeId: "rt:codex", preset: "workspace_write" } });
    const agentId = s.get("workOrders", workOrderId).managed!.agentId!;
    const approval = s.get("agents", agentId).spawnApprovalRequestId;
    if (approval) s.run("user", { type: "request.respond", payload: { requestId: approval, by: "user", optionId: "approve" } });
    const turnId = boot(s, agentId, base).currentTurnId!;
    report(s, agentId);
    endTurn(s, agentId);
    s.succeed(s.one("checkpoint.commit"), { commit: checkpointCommit, skipped: null, head: checkpointCommit,
      excludedLarge: [], excludedArtifacts: [] });
    s.run("user", { type: "work_order.control", payload: { ...address, action: "confirm_step", stepId, turnId } });
    return { agentId, turnId, checkpointCommit };
  };
  const first = write("s1", "c0ffee", "a".repeat(40));
  const last = write("s2", first.checkpointCommit, "b".repeat(40));
  const checkpoints = [first, last];
  s.run("user", { type: "work_order.review", payload: { ...address, criterionId: "r1-c2", status: "na", evidence: "未更改数据库表结构" } });
  s.run("user", { type: "work_order.review", payload: { ...address, criterionId: "r1-c1", status: "passed", evidence: "核对两次提交" } });
  const payload = { ...address, mergeVersion: 0, sourceBranch, sourceCommit: last.checkpointCommit,
    targetBranch: "main", targetCommit: "c".repeat(40) };
  expect(s.try("user", { type: "work_order.merge", payload })).toMatchObject({ ok: false });
  for (const proposed of [[last], [{ ...first, turnId: last.turnId }, last], [first, first]]) {
    expect(s.try("user", { type: "work_order.merge", payload: { ...payload, checkpoints: proposed } })).toMatchObject({ ok: false });
  }
  const { mergeId } = s.run("user", { type: "work_order.merge", payload: { ...payload, checkpoints } }).result as { mergeId: string };
  const merge = s.get("merges", mergeId);
  expect(merge.approval?.checkpoints).toEqual(checkpoints);
  expect(mergeProblem(s.state, merge)).toBeNull();
  expect(managedSources(s.state, projectId, merge).checkpoints).toEqual([]);
  const partial = { ...merge, approval: { ...merge.approval!, checkpoints: [last] } };
  expect(managedSources(s.state, projectId, partial).checkpoints.sort()).toEqual(checkpoints.map(c => c.checkpointCommit));
  const snapshot = new MemoryState();
  for (const event of s.state.log) snapshot.applyEvent(JSON.parse(JSON.stringify(event.body)), event.commandId);
  const order = s.get("workOrders", workOrderId);
  const previous = order.plan[0]!;
  snapshot.applyEvent({ type: "work_order.updated", payload: { ...order, plan: [
    { ...previous, managed: { ...previous.managed!, proof: { ...previous.managed!.proof!, revision: 2 } } }, order.plan[1]!,
  ] } });
  expect(mergeProblem(snapshot, merge)).toContain("步骤");
  expect(managedSources(snapshot, projectId, merge).checkpoints.sort()).toEqual(checkpoints.map(c => c.checkpointCommit));
  snapshot.applyEvent({ type: "work_order.updated", payload: order });
  snapshot.applyEvent({ type: "work_order.updated", payload: { ...order, id: "other" } });
  snapshot.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", first.agentId), id: "other-agent", workOrderId: "other" } });
  snapshot.applyEvent({ type: "agent_turn.updated", payload: { ...s.get("agentTurns", first.turnId), id: "other-turn",
    agentId: "other-agent", workOrderId: "other" } });
  expect(managedSources(snapshot, projectId, merge).checkpoints).toEqual([first.checkpointCommit]);
  snapshot.applyEvent({ type: "work_order.updated", payload: { ...order, managed: { ...order.managed!,
    criteria: order.managed!.criteria.map(c => c.status === "na" ? { ...c, evidence: undefined } : c) } } });
  expect(mergeProblem(snapshot, merge)).toContain("验收证据");
  s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1",
    oldTarget: payload.targetCommit, skipCheck: true, checkedOutAt: null });
  expect(s.pending("merge.apply")).toHaveLength(0);
  s.succeed(s.one("merge.check"), { status: "passed", results: [], phase: "check", noSandbox: true });
  expect(s.pending("merge.apply")).toHaveLength(0);
});

it("keeps acceptance separate from a one-shot, commit-bound merge and refuses a sandbox waiver", () => {
  const { s, projectId, dotId } = setup();
  const sourceBranch = "opendots/feature";
  const workspaceId = worktree(s, dotId, projectId, sourceBranch);
  const { requestId } = s.run("user", { type: "command_config.propose", payload: {
    projectId, kind: "check", name: "test", commandLine: "pnpm test", runOn: { afterReport: false, beforeMerge: true },
  } }).result as { requestId: string };
  s.run("user", { type: "request.respond", payload: { requestId, optionId: "approve", by: "user" } });
  const { workOrderIds: [workOrderId] } = s.run("user", { type: "goal.create", payload: {
    title: "开发", items: [{ dotId, title: "提交", description: "修复", criteria: ["通过"], allowMerge: true,
      scope: { kind: "project", projectId, workspaceId } }],
  } }).result as { workOrderIds: [string] };
  const address = { workOrderId, revision: 1 };
  s.run("user", { type: "work_order.dispatch", payload: { ...address, runtimeId: "rt:codex", preset: "workspace_write" } });
  const id = s.get("workOrders", workOrderId).managed!.agentId!;
  const approval = s.get("agents", id).spawnApprovalRequestId;
  if (approval) s.run("user", { type: "request.respond", payload: { requestId: approval, by: "user", optionId: "approve" } });
  boot(s, id);
  report(s, id);
  endTurn(s, id);
  const sourceCommit = "a".repeat(40), targetCommit = "b".repeat(40);
  s.succeed(s.one("checkpoint.commit"), { commit: sourceCommit, skipped: null, head: sourceCommit, excludedLarge: [], excludedArtifacts: [] });
  s.run("user", { type: "work_order.review", payload: { ...address, criterionId: "r1-c1", status: "passed", evidence: "核对提交" } });
  expect(s.pending("merge.prepare")).toHaveLength(0);
  expect(s.try("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch } })).toMatchObject({ ok: false });
  const currentMerge = () => ({ type: "work_order.merge", payload: { ...address,
    mergeVersion: s.get("workOrders", workOrderId).managed!.mergeVersion ?? 0,
    sourceCommit, targetCommit, sourceBranch, targetBranch: "main" } } as const);
  const merge = currentMerge();
  expect(s.try("user", { ...merge, payload: { ...merge.payload, sourceCommit: targetCommit } })).toMatchObject({ ok: false });
  const { mergeId } = s.run("user", merge).result as { mergeId: string };
  expect(s.try("user", merge)).toMatchObject({ ok: false, code: "conflict" });
  expect(s.try("user", currentMerge())).toMatchObject({ ok: false, code: "conflict" });
  const authorized = s.get("merges", mergeId);
  expect(currentMerge().payload.mergeVersion).toBe(1);
  expect(authorized.approval?.mergeVersion).toBe(1);
  const stale = { ...authorized, approval: { ...authorized.approval!, mergeVersion: 2 } };
  expect(mergeProblem(s.state, stale)).toContain("变化");
  expect(managedSources(s.state, projectId, stale).checkpoints).toEqual([sourceCommit]);
  expect(mergeProblem(s.state, authorized)).toBeNull();
  expect(managedSources(s.state, projectId).checkpoints).toEqual([sourceCommit]);
  expect(managedSources(s.state, projectId, authorized).checkpoints).toEqual([]);
  const purged = new MemoryState();
  for (const entry of s.state.log) purged.applyEvent(JSON.parse(JSON.stringify(entry.body)), entry.commandId);
  const reviewed = s.get("workOrders", workOrderId);
  purged.applyEvent({ type: "work_order.updated", payload: { ...reviewed, managed: { ...reviewed.managed!,
    criteria: reviewed.managed!.criteria.map(c => ({ ...c, evidence: undefined, evidenceClearedAt: s.now })) } } });
  expect(mergeProblem(purged, authorized)).toContain("证据已清除");
  expect(managedSources(purged, projectId, authorized).checkpoints).toEqual([sourceCommit]);
  expect(managedSources(s.state, projectId, { ...authorized, workOrderId: "other" }).checkpoints).toEqual([sourceCommit]);
  expect(managedSources(s.state, projectId, { ...authorized, approval: { ...authorized.approval!, revision: 2 } }).checkpoints).toEqual([sourceCommit]);
  expect(legacyView(s.state).get("merges", mergeId)).toBeNull();
  s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1",
    oldTarget: targetCommit, skipCheck: true, checkedOutAt: null });
  expect(legacyView(s.state).find("checkRuns", { mergeId })).toHaveLength(0);
  s.succeed(s.one("merge.check"), { status: "passed", results: [], phase: "check", noSandbox: true });
  expect(s.try("user", { type: "branch.merge.skip_checks", payload: { mergeId } })).toMatchObject({ ok: false });
  expect(s.pending("merge.apply")).toHaveLength(0);
  expect(s.try("user", merge)).toMatchObject({ ok: false, code: "conflict" });
  const pending = s.run("user", currentMerge()).result as { mergeId: string };
  const beforeRevoke = currentMerge();
  s.run("user", { type: "work_order.control", payload: { ...address, action: "cancel_merge", mergeId: pending.mergeId } });
  expect(s.pending("merge.prepare")).toHaveLength(0);
  expect(s.try("user", beforeRevoke)).toMatchObject({ ok: false, code: "conflict" });
  const goalId = s.get("workOrders", workOrderId).managed!.goalId;
  for (const action of ["pause", "cancel"] as const) {
    const beforeStop = currentMerge();
    s.run("user", { type: "goal.control", payload: { goalId, revisions: [address], action } });
    expect(s.try("user", beforeStop)).toMatchObject({ ok: false, code: "conflict" });
    const inCheck = s.run("user", currentMerge()).result as { mergeId: string };
    const duringCheck = currentMerge();
    s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1",
      oldTarget: targetCommit, skipCheck: false, checkedOutAt: null });
    s.run("user", { type: "goal.control", payload: { goalId, revisions: [address], action } });
    expect(s.get("merges", inCheck.mergeId)).toMatchObject({ status: "blocked", revokedAt: s.now });
    expect(s.try("user", duringCheck)).toMatchObject({ ok: false, code: "conflict" });
    expect(s.pending("merge.prepare")).toHaveLength(0);
    expect(s.pending("merge.check")).toHaveLength(0);
    expect(s.pending("merge.apply")).toHaveLength(0);
  }
  const mismatch = s.run("user", currentMerge()).result as { mergeId: string };
  s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1",
    oldTarget: targetCommit, skipCheck: false, checkedOutAt: null });
  s.succeed(s.one("merge.check"), { status: "passed", results: [], phase: "check", tree: "wrong" });
  expect(s.get("merges", mismatch.mergeId).status).toBe("check_failed");
  expect(s.pending("merge.apply")).toHaveLength(0);
  const next = s.run("user", currentMerge()).result as { mergeId: string };
  s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m2", tree: "t2",
    oldTarget: targetCommit, skipCheck: false, checkedOutAt: null });
  const commandConfigId = s.state.find("commandConfigs", { projectId, kind: "check", status: "approved" })[0]!.id;
  s.succeed(s.one("merge.check"), { status: "passed", phase: "check", tree: "t2", results: [{
    commandConfigId, name: "test", commandLine: "pnpm test", status: "passed", exitCode: 0, durationMs: 1,
    outputTail: "", outputFile: null,
  }] });
  const applying = s.one("merge.apply");
  const duringApply = currentMerge();
  s.state.setEffectStatus(applying.effectId, "running", s.now);
  s.run("user", { type: "goal.control", payload: { goalId, revisions: [address], action: "pause" } });
  expect(s.get("merges", next.mergeId)).toMatchObject({ status: "applying", revokedAt: s.now });
  expect(mergeProblem(s.state, s.get("merges", next.mergeId))).toContain("已撤销");
  s.succeed(applying, { outcome: "stale", mergeCommit: null, message: "moved" });
  expect(s.get("merges", next.mergeId).status).toBe("blocked");
  expect(s.try("user", duringApply)).toMatchObject({ ok: false, code: "conflict" });
  expect(s.pending("merge.prepare")).toHaveLength(0);
});
