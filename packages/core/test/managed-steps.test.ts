// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { CommandBody, goalReport, OrderReview, WorkOrder, type CriterionRule } from "@opendots/contracts";
import { boot, endTurn, report, setup, spawn, worktree } from "./regress/helpers.ts";
import { builtinRuntime } from "../src/handlers/runtime-records.ts";

const steps = [
  { title: "核对目录", kind: "execute", dependsOn: [] },
  { title: "复查目录", kind: "review", dependsOn: [0] },
];
function fixture() {
  const { s, dotId, projectId, rootWs } = setup();
  const item = { dotId, title: "核对", description: "只检查原始文件", criteria: ["可复核"],
    scope: { kind: "project", projectId, workspaceId: rootWs } };
  const create = (patch: object, group = {}) => CommandBody.parse({ type: "goal.create",
    payload: { title: "测试", ...group, items: [{ ...item, ...patch }] } });
  const open = (patch: object, group = {}) => (s.run("user", create(patch, group)).result as { workOrderIds: string[] }).workOrderIds[0]!;
  const audit = () => {
    const { requestId } = s.run("user", { type: "command_config.propose", payload: {
      projectId, kind: "check", name: "audit", commandLine: "run audit", runOn: { readOnlyAgents: true },
    } }).result as { requestId: string };
    s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
    return s.state.find("commandConfigs", { projectId, kind: "check", status: "approved" })[0]!.id;
  };
  const finish = (id: string) => {
    const agent = s.get("workOrders", id).managed!.agentId!;
    const turn = boot(s, agent).currentTurnId!;
    report(s, agent);
    endTurn(s, agent);
    return { agent, turn };
  };
  return { s, open, create, finish, audit, dotId, projectId, rootWs };
}
const dispatch = (workOrderId: string, stepId?: string, extra = {}) => CommandBody.parse({
  type: "work_order.dispatch", payload: { workOrderId, revision: 1, stepId, runtimeId: "rt:codex", preset: "read_only", ...extra },
});
const confirm = (workOrderId: string, stepId: string, turnId: string, failure?: string) => CommandBody.parse({
  type: "work_order.control", payload: { workOrderId, revision: 1, stepId, turnId, action: "confirm_step", failure },
});
const review = (workOrderId: string, status = "passed", n = 1) => CommandBody.parse({ type: "work_order.review",
  payload: { workOrderId, revision: 1, criterionId: "r1-c" + n, status, evidence: "本人对照产物和原始记录" } });

it("T07 rejects invalid step graphs atomically and preserves per-step approvals in one revision", () => {
  const { s, open, create, finish } = fixture();
  for (const dependsOn of [[0], [1], [5]]) {
    expect(s.try("user", create({ steps: [{ ...steps[0], dependsOn }, steps[1]] }))).toMatchObject({ ok: false });
  }
  expect(s.state.find("workOrders", {})).toHaveLength(0);
  const id = open({ steps });
  expect(s.try("user", dispatch(id))).toMatchObject({ ok: false });
  expect(s.try("user", dispatch(id, "s2"))).toMatchObject({ ok: false });
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
  s.run("user", dispatch(id, "s1"));
  const a = finish(id);
  expect(s.try("user", dispatch(id, "s2"))).toMatchObject({ ok: false });
  s.run("user", confirm(id, "s1", a.turn));
  expect(s.try("user", dispatch(id, "s1"))).toMatchObject({ ok: false });
  expect(s.try("user", dispatch(id, "s2", { preset: "workspace_write" }))).toMatchObject({ ok: false });
  expect(s.try("user", dispatch(id, "s2", { runtimeVersion: { accountId: "old", updatedAt: "old" } }))).toMatchObject({ ok: false });
  expect(s.state.find("agents", { workOrderId: id })).toHaveLength(1);
  s.run("user", dispatch(id, "s2"));
  const b = finish(id);
  expect(b.agent).not.toBe(a.agent);
  const reviewer = s.get("agents", b.agent);
  expect(reviewer.preset).toBe("read_only");
  expect(reviewer.brief).toContain("独立只读审查");
  expect(reviewer.brief).not.toContain("改好了");
  expect(s.try("user", confirm(id, "s2", a.turn))).toMatchObject({ ok: false });
  s.run("user", confirm(id, "s2", b.turn));
  expect(s.get("workOrders", id).status).toBe("working");
  s.run("user", review(id));
  const closed = WorkOrder.parse(s.get("workOrders", id));
  expect(closed).toMatchObject({ status: "completed", managed: { revision: 1 },
    plan: [{ status: "done", agentIds: [a.agent] }, { status: "done", agentIds: [b.agent] }] });
});

it("T07 blocks a failed predecessor without blocking an unrelated step, never retries automatically", () => {
  const { s, open, finish } = fixture();
  const id = open({ steps: [...steps, { ...steps[0], title: "检查依赖" }] });
  s.run("user", dispatch(id, "s1"));
  expect(s.try("user", dispatch(id, "s3"))).toMatchObject({ ok: false });
  const a = finish(id);
  s.run("user", confirm(id, "s1", a.turn, "无法复现"));
  expect(s.try("user", dispatch(id, "s2"))).toMatchObject({ ok: false });
  s.run("user", dispatch(id, "s3"));
  const b = finish(id);
  s.run("user", confirm(id, "s3", b.turn));
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
  expect(s.state.find("agents", { workOrderId: id })).toHaveLength(2);
  expect(s.get("workOrders", id).plan.map(p => p.status)).toEqual(["blocked", "pending", "done"]);
});

it("T27 requires a separate approval for a new reviewer and rechecks the writer account", () => {
  const { s, open, finish } = fixture();
  const runtime = builtinRuntime("rt:codex", s.now)!;
  runtime.status = { ...runtime.status, state: "ready", models: ["author", "reviewer"] };
  s.state.applyEvent({ type: "runtime.updated", payload: runtime });
  const id = open({ steps });
  s.run("user", dispatch(id, "s1", { model: "author" }));
  const a = finish(id);
  s.run("user", confirm(id, "s1", a.turn));
  s.state.applyEvent({ type: "runtime.updated", payload: { ...runtime, accountId: "other" } });
  expect(s.try("user", dispatch(id, "s2", { model: "reviewer" }))).toMatchObject({ ok: false });
  expect(s.pending("agent.start")).toHaveLength(0);
  s.state.applyEvent({ type: "runtime.updated", payload: runtime });
  s.run("user", dispatch(id, "s2", { model: "reviewer" }));
  const b = finish(id);
  expect(s.get("agents", b.agent)).toMatchObject({ model: "reviewer", preset: "read_only" });
  s.run("user", confirm(id, "s2", b.turn));
  expect(s.get("workOrders", id).status).toBe("working");
  expect(s.try("user", dispatch(id, "s2", { model: "reviewer" }))).toMatchObject({ ok: false });
  s.run("user", review(id));
  expect(s.get("workOrders", id).status).toBe("completed");
});

it("T27 keeps the goal budget on review steps", () => {
  const { s, open, finish } = fixture();
  const id = open({ steps }, { budgetUsd: 1 });
  expect(s.try("user", dispatch(id, "s1"))).toMatchObject({ ok: false });
  s.run("user", dispatch(id, "s1", { reserveUsd: 0.2 }));
  const a = finish(id);
  s.run("user", confirm(id, "s1", a.turn));
  expect(s.try("user", dispatch(id, "s2", { reserveUsd: 2 }))).toMatchObject({ ok: false });
  expect(s.try("user", dispatch(id, "s2"))).toMatchObject({ ok: false });
  expect(s.state.find("agents", { workOrderId: id })).toHaveLength(1);
});

it.each(["failed", "passed", "missing-tree", "wrong-head", "wrong-name", "wrong-exit"] as const)("T10 requires a matching trusted run (%s)", variant => {
  const { s, open, finish, audit } = fixture();
  const commandConfigId = audit();
  const id = open({ criterionRules: [{ checkName: "audit" }] });
  expect(s.try("user", review(id))).toMatchObject({ ok: false });
  s.run("user", dispatch(id));
  const { turn } = finish(id);
  const status = variant === "failed" ? "failed" : "passed";
  s.succeed(s.one("check_run.execute"), {
    status, results: [{ commandConfigId, name: variant === "wrong-name" ? "other" : "audit", commandLine: "run audit", status,
      exitCode: status === "passed" && variant !== "wrong-exit" ? 0 : 1, durationMs: 11, outputTail: "", outputFile: null }], artifacts: [],
    tree: variant === "missing-tree" ? null : "tree-1", headCommit: variant === "wrong-head" ? "badbad" : "c0ffee",
  });
  expect(s.try("user", review(id)).ok).toBe(variant === "passed");
  const m = s.get("workOrders", id).managed!;
  if (variant === "failed" || variant === "passed")
    expect(m.criteria[0]).toMatchObject({ source: "check", status, turnId: turn, checkRunId: s.get("agentTurns", turn).checkRunId });
  expect(s.get("workOrders", id).status).toBe(variant === "passed" ? "completed" : "working");
});

it.each(["root", "unchanged", "next-step", "after-review", "changed-tree"])("T10 pins the checked HEAD across agents (%s)", variant => {
  const { s, open, finish, audit, dotId, projectId, rootWs } = fixture();
  const workspaceId = variant === "unchanged" ? worktree(s, dotId, projectId) : rootWs;
  const commandConfigId = audit();
  const id = open({ scope: { kind: "project", projectId, workspaceId }, criterionRules: [{ checkName: "audit" }],
    steps: variant === "after-review" ? [] : steps });
  s.run("user", dispatch(id, variant === "after-review" ? undefined : "s1"));
  const { turn } = finish(id);
  if (variant === "unchanged") {
    s.succeed(s.one("checkpoint.commit"), { commit: null, skipped: "no_changes", head: "c0ffee", excludedLarge: [], excludedArtifacts: [] });
    expect(s.get("agentTurns", turn).checkpointUnchangedHead).toBe("c0ffee");
  }
  s.succeed(s.one("check_run.execute"), { status: "passed", artifacts: [], headCommit: "c0ffee", tree: "tree-1",
    results: [{ commandConfigId, name: "audit", commandLine: "run audit", status: "passed",
      exitCode: 0, durationMs: 10, outputTail: "", outputFile: null }] });
  if (variant === "after-review") {
    s.run("user", review(id));
    expect(s.get("workOrders", id).managed?.criteria[0]).toMatchObject({ proofHead: "c0ffee", checkTree: "tree-1" });
  } else {
    s.run("user", confirm(id, "s1", turn));
    const proof = s.get("workOrders", id).plan[0]!.managed!.proof!;
    expect(proof).toMatchObject({ proofHead: "c0ffee", checkTree: "tree-1" });
    expect(proof.checkpointCommit).toBeUndefined();
    if (variant === "changed-tree") {
      s.state.applyEvent({ type: "check_run.updated", payload: { ...s.get("checkRuns", proof.checkRunId!), tree: "tree-2" } });
      expect(s.try("user", dispatch(id, "s2"))).toMatchObject({ ok: false });
      return;
    }
  }
  if (variant === "next-step") {
    s.run("user", dispatch(id, "s2"));
    boot(s, s.get("workOrders", id).managed!.agentId!, "badbad");
  } else {
    const { agentId } = spawn(s, dotId, workspaceId, { preset: "read_only" });
    boot(s, agentId, "badbad");
  }
  expect(s.get("workOrders", id).managed?.changedHead).toBe("badbad");
  expect(s.try("user", dispatch(id, "s2"))).toMatchObject({ ok: false });
  expect(goalReport([s.get("workOrders", id)])?.state.status).not.toBe("completed");
});

it("T10 a new writer checkpoint cannot cover a missing startup HEAD between steps", () => {
  const { s, open, finish, dotId, projectId } = fixture();
  const workspaceId = worktree(s, dotId, projectId);
  const id = open({ scope: { kind: "project", projectId, workspaceId },
    steps: [steps[0], { ...steps[1], kind: "execute" }] });
  s.run("user", dispatch(id, "s1"));
  const { turn } = finish(id);
  s.succeed(s.one("checkpoint.commit"), { commit: null, skipped: "no_changes", head: "c0ffee", excludedLarge: [], excludedArtifacts: [] });
  s.run("user", confirm(id, "s1", turn));
  s.run("user", dispatch(id, "s2", { preset: "workspace_write" }));
  const agentId = s.get("workOrders", id).managed!.agentId!;
  const requestId = s.get("agents", agentId).spawnApprovalRequestId;
  if (requestId) s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
  s.succeed(s.one("agent.start"), { nativeThreadId: "thread", processId: "process", headCommit: null });
  const turnId = s.get("agents", agentId).currentTurnId!;
  s.ingest(agentId, { type: "turn.updated", turnId, status: "running", nativeTurnId: "t1" });
  report(s, agentId);
  endTurn(s, agentId);
  const commit = "b".repeat(40);
  s.succeed(s.one("checkpoint.commit"), { commit, head: commit, skipped: null, excludedLarge: [], excludedArtifacts: [] });
  expect(s.get("workOrders", id).managed?.changedHead).toBe(commit);
  expect(s.try("user", confirm(id, "s2", turnId))).toMatchObject({ ok: false });
});

it("T11 deferred evidence stays pending, only declared conditions allow N/A", () => {
  const { s, open } = fixture();
  const criterionRules: CriterionRule[] = [{}, {}, { applicableWhen: "仅涉及 Linux 时" }];
  const id = open({ criteria: ["离线", "实机", "Linux"], criterionRules });
  expect(OrderReview.safeParse({ criterionId: "r1-c1", workOrderId: id, revision: 1, status: "passed", evidence: " " }).success).toBe(false);
  s.run("user", review(id));
  s.run("user", review(id, "pending", 2));
  expect(s.try("user", review(id, "na", 2))).toMatchObject({ ok: false });
  s.run("user", review(id, "na", 3));
  expect(goalReport([s.get("workOrders", id)])?.rows[0]?.unchecked).toEqual(["实机"]);
  expect(s.get("workOrders", id).status).toBe("working");
  s.run("user", review(id, "passed", 2));
  expect(goalReport([s.get("workOrders", id)])?.state.status).toBe("completed");
});

it("T11 keeps a visible history of deferred requirements explicitly removed in a revision", () => {
  const { s, open } = fixture();
  const id = open({ criteria: ["离线", "实机"] });
  s.run("user", review(id, "pending", 2));
  s.run("user", { type: "work_order.control", payload: {
    workOrderId: id, action: "revise", revision: 1, description: "仅核对离线结果", criteria: ["离线"],
  } });
  expect(s.try("user", review(id)).ok).toBe(false);
  s.run("user", { type: "work_order.review", payload: {
    workOrderId: id, revision: 2, criterionId: "r2-c1", status: "passed", evidence: "离线报告 A",
  } });
  const wo = s.get("workOrders", id);
  expect(wo.status).toBe("completed");
  expect(wo.managed!.history[0]!.reason).toContain("实机");
  expect(wo.managed!.history[0]!.criteria[1]).toMatchObject({ title: "实机", status: "pending" });
});
