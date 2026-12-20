// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { managedAgentProblem, mergeProblem } from "../src/index.ts";
import { accept, appendBatch, createOrder, deliveriesOf, openOrder, setupA, update } from "./m2-a-helpers.ts";
import { boot, endTurn, report, setup, spawn, worktree } from "./regress/helpers.ts";

it("T05 同一 Dot 的 B 工作区不可借 A 单、省略或伪造单号来创建、派发或合并", () => {
  const { s, spec: dotId, projectId } = setupA();
  const a = openOrder(s, dotId);
  const b = openOrder(s, dotId);
  const { workspaceId } = s.run("dot", { type: "workspace.request", payload: {
    dotId, projectId, kind: "worktree", shortName: "private-b", workOrderId: b,
  } }).result as { workspaceId: string };
  const branch = "opendots/private-b";
  s.succeed(s.one("workspace.create_worktree"), { path: "/private/b-path", branch, headCommit: "base1" });
  const start = { workspaceId, title: "处理", brief: "核对", preset: "workspace_write" } as const;
  const before = s.state.log.length;
  expect(s.try("user", { type: "goal.create", payload: { title: "新目标", items: [{
    dotId, title: "A", description: "核对", criteria: ["记录"], scope: { kind: "project", projectId, workspaceId },
  }] } })).toMatchObject({ ok: false, code: "forbidden" });
  expect(s.try("user", { type: "agent.create", payload: start })).toMatchObject({ ok: false, code: "forbidden" });
  for (const workOrderId of [undefined, a, "wo_forged"]) {
    const denied = [
      s.try("dot", { type: "agent.spawn", payload: { ...start, dotId, workOrderId } }),
      ...[branch, "refs/heads/" + branch, branch + "~0", "HEAD", "a".repeat(40)].map(sourceBranch => s.try("dot", {
        type: "branch.merge", payload: { dotId, projectId, sourceBranch, workOrderId },
      })),
      s.try("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "other", targetBranch: branch, workOrderId } }),
      s.try("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "other", targetBranch: branch + "^0", workOrderId } }),
      ...[branch, "refs/heads/" + branch, branch + "^0"].map(baseRef => s.try("dot", {
        type: "workspace.request", payload: { dotId, projectId, kind: "worktree", workOrderId, baseRef },
      })),
    ];
    for (const result of denied) expect(result).toMatchObject({ ok: false, code: "forbidden" });
    expect(JSON.stringify(denied)).not.toMatch(/private-b|b-path/);
    expect(JSON.stringify(denied)).not.toContain(b);
  }
  expect(s.state.log).toHaveLength(before);
  expect(s.state.find("agents", {})).toEqual([]);
  expect(s.state.find("merges", {})).toEqual([]);
  expect(s.pending("agent.start")).toEqual([]);
  expect(s.pending("merge.prepare")).toEqual([]);
  expect(s.pending("workspace.create_worktree")).toEqual([]);
  expect(s.try("user", { type: "workspace.create", payload: { projectId, baseRef: branch } })).toMatchObject({ ok: false, code: "forbidden" });
  expect(s.try("dot", { type: "workspace.request", payload: {
    dotId, projectId, kind: "worktree", workOrderId: b, baseRef: branch,
  } }).ok).toBe(true);
  // The rejected writer never took the lock. A matching owner starts immediately.
  const writer = spawn(s, dotId, workspaceId, { workOrderId: b });
  expect(boot(s, writer.agentId).status).toBe("running");
});

it("T05 即使是可共用的项目根目录，去重键也不能返回另一单的 Agent", () => {
  const { s, spec: dotId, rootWs } = setupA();
  const a = openOrder(s, dotId);
  const b = openOrder(s, dotId);
  const payload = { dotId, workspaceId: rootWs, title: "查看", brief: "只读核对", preset: "read_only", dedupeKey: "same" } as const;
  const first = s.run("dot", { type: "agent.spawn", payload: { ...payload, workOrderId: b } }).result as { agentId: string };
  expect(s.try("dot", { type: "agent.spawn", payload: { ...payload, workOrderId: a } }))
    .toMatchObject({ ok: false, code: "conflict" });
  expect(s.run("dot", { type: "agent.spawn", payload: { ...payload, workOrderId: b } }).result)
    .toMatchObject({ agentId: first.agentId, deduplicated: true });
  expect(s.state.find("agents", {})).toHaveLength(1);
});

it("T05 旧记录发生工作区错配后，接管、收编、继续、启动和执行合并都重新核对归属", () => {
  const { s, spec: dotId, projectId } = setupA();
  const a = openOrder(s, dotId);
  const b = openOrder(s, dotId);
  const branch = "opendots/old-checkout";
  const workspaceId = worktree(s, dotId, projectId, branch);
  const { agentId } = s.run("user", { type: "agent.create", payload: {
    workspaceId, title: "待交接", brief: "核对", preset: "read_only",
  } }).result as { agentId: string };
  const old = spawn(s, dotId, workspaceId, { preset: "read_only" });
  const { mergeId } = s.run("dot", { type: "branch.merge", payload: {
    dotId, projectId, sourceBranch: branch, workOrderId: a,
  } }).result as { mergeId: string };
  const merge = s.get("merges", mergeId);
  expect(mergeProblem(s.state, merge)).toBeNull();
  expect(managedAgentProblem(s.state, s.get("agents", old.agentId), s.now)).toBeNull();
  // A previously valid effect has been dequeued. Restore an older projection in
  // which the same workspace locator belongs to B, before the driver sees it.
  s.state.applyEvent({ type: "workspace.updated", payload: { ...s.get("workspaces", workspaceId), workOrderId: b } });
  const before = s.state.log.length;
  for (const workOrderId of [undefined, a, "wo_unknown"]) {
    expect(s.try("user", { type: "agent.handover", payload: { agentId, dotId, workOrderId } }))
      .toMatchObject({ ok: false, code: "forbidden" });
    expect(mergeProblem(s.state, { ...merge, workOrderId: workOrderId ?? null })).toBeTruthy();
    expect(managedAgentProblem(s.state, { ...s.get("agents", old.agentId), workOrderId: workOrderId ?? null }, s.now)).toBeTruthy();
  }
  expect(s.try("dot", { type: "work_order.open", payload: { dotId, title: "接管", adoptAgentIds: [old.agentId] } }))
    .toMatchObject({ ok: false, code: "forbidden" });
  expect(s.try("user", { type: "agent.message.send", payload: { agentId: old.agentId, from: "user", text: "继续" } }))
    .toMatchObject({ ok: false, code: "forbidden" });
  expect(s.state.log).toHaveLength(before);
  expect(s.get("agents", agentId).dotId).toBeNull();
  expect(s.get("agents", old.agentId).outbox).toEqual([]);
  expect(s.pending("merge.apply")).toEqual([]);
});

it("T08 同一目标合并排队且发布待批，暂停改为只打包后两项旧批准都不能启动", () => {
  const { s, projectId, dotId, rootWs } = setup();
  const sourceBranch = "opendots/release";
  const workspaceId = worktree(s, dotId, projectId, sourceBranch);
  const { requestId } = s.run("user", { type: "command_config.propose", payload: {
    projectId, kind: "check", name: "test", commandLine: "pnpm test", runOn: { afterReport: false, beforeMerge: true },
  } }).result as { requestId: string };
  s.run("user", { type: "request.respond", payload: { requestId, optionId: "approve", by: "user" } });
  const { goalId, workOrderIds: [build, release] } = s.run("user", { type: "goal.create", payload: {
    title: "交付", items: [
      { dotId, title: "实现", description: "交付修改", criteria: ["提交"], allowMerge: true,
        scope: { kind: "project", projectId, workspaceId } },
      { dotId, title: "交付范围", description: "打包并发布", criteria: ["确认发布"], budgetUsd: 1,
        scope: { kind: "project", projectId, workspaceId: rootWs } },
    ],
  } }).result as { goalId: string; workOrderIds: [string, string] };
  const address = { workOrderId: build, revision: 1 };
  const pending = { workOrderId: release, revision: 1 };
  s.run("user", { type: "work_order.dispatch", payload: {
    ...pending, runtimeId: "rt:codex", preset: "read_only", requireApproval: true,
  } });
  const awaiting = s.get("agents", s.get("workOrders", release).managed!.agentId!);
  const approve = { type: "request.respond", payload: { requestId: awaiting.spawnApprovalRequestId!, optionId: "approve", by: "user" } } as const;
  expect(s.get("requests", approve.payload.requestId).status).toBe("pending");
  s.run("user", { type: "work_order.dispatch", payload: { ...address, runtimeId: "rt:codex", preset: "workspace_write" } });
  const id = s.get("workOrders", build).managed!.agentId!;
  const approval = s.get("agents", id).spawnApprovalRequestId;
  if (approval) s.run("user", { type: "request.respond", payload: { requestId: approval, by: "user", optionId: "approve" } });
  boot(s, id);
  report(s, id);
  endTurn(s, id);
  const sourceCommit = "a".repeat(40), targetCommit = "b".repeat(40);
  s.succeed(s.one("checkpoint.commit"), { commit: sourceCommit, skipped: null, head: sourceCommit, excludedLarge: [], excludedArtifacts: [] });
  s.run("user", { type: "work_order.review", payload: { ...address, criterionId: "r1-c1", status: "passed", evidence: "已核对" } });
  s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "unrelated" } });
  const blocker = s.one("merge.prepare");
  const merge = { type: "work_order.merge", payload: {
    ...address, mergeVersion: 0, sourceBranch, sourceCommit, targetBranch: "main", targetCommit,
  } } as const;
  const { mergeId } = s.run("user", merge).result as { mergeId: string };
  expect(s.get("merges", mergeId).status).toBe("queued");
  const preview = { ...merge, payload: { ...merge.payload, mergeVersion: 1 } };
  s.run("user", { type: "goal.control", payload: { goalId, action: "pause", revisions: [address, pending] } });
  s.run("user", { type: "work_order.control", payload: {
    workOrderId: release, revision: 2, action: "revise", description: "只打包，不发布", criteria: ["核对压缩包"],
  } });
  expect(s.get("workOrders", release)).toMatchObject({ description: "只打包，不发布", managed: {
    revision: 3, paused: true, history: [{ description: "打包并发布" }], criteria: [{ title: "核对压缩包" }],
  } });
  expect(s.get("merges", mergeId)).toMatchObject({ status: "blocked", revokedAt: expect.any(String) });
  expect(s.get("requests", approve.payload.requestId).status).toBe("cancelled");
  expect(s.try("user", approve).ok).toBe(false);
  expect(s.try("user", preview)).toMatchObject({ ok: false, code: "conflict" });
  s.succeed(blocker, { conflicted: true, conflictFiles: ["fixture"], mergeCommit: null, tree: null,
    oldTarget: targetCommit, skipCheck: false, checkedOutAt: null });
  expect(s.pending("agent.start")).toEqual([]);
  expect(s.pending("merge.prepare")).toEqual([]);
  expect(s.pending("merge.apply")).toEqual([]);
  expect(s.state.find("merges", { workOrderId: build })).toHaveLength(1);
});

it("T23 旧单待批且消息未送达，拒单后关联改派，旧材料留在原处，归档后不能补批", () => {
  const { s, chief, spec, spec2, rootWs, projectId } = setupA();
  const secret = "private-original-179";
  const old = createOrder(s, chief, spec, { description: secret });
  accept(s, spec, old);
  const { agentId, approvalRequestId } = spawn(s, spec, rootWs, { workOrderId: old, network: true });
  const requestId = approvalRequestId!;
  const archive = { type: "dot.archive", payload: { dotId: spec, confirm: true } } as const;
  const approve = { type: "request.respond", payload: { requestId, optionId: "approve", by: "user" } } as const;
  s.run("user", { type: "dot.message.send", payload: { dotId: spec, text: "旧补充 " + secret } });
  expect(s.get("requests", requestId).status).toBe("pending");
  expect(s.try("user", archive)).toMatchObject({ ok: false, code: "conflict" });
  expect(update(s, spec, old, { status: "rejected", rejectReason: "需要其他负责人" }).ok).toBe(true);
  expect(s.try("dot", { type: "workspace.request", payload: {
    dotId: spec, projectId, workOrderId: old, kind: "existing_dir", path: "/old",
  } })).toMatchObject({ ok: false, code: "forbidden" });
  expect(s.get("agents", agentId).status).toBe("archived");
  expect(s.get("requests", requestId).status).toBe("cancelled");
  const next = createOrder(s, chief, spec2, { title: "新负责人", description: "只核对公开信息", basedOnWorkOrderId: old });
  expect(s.get("workOrders", next)).toMatchObject({ basedOnWorkOrderId: old, dotId: spec2 });
  expect(JSON.stringify([s.get("workOrders", next), deliveriesOf(s, spec2)])).not.toContain(secret);
  expect(s.try("user", archive)).toMatchObject({ ok: false, message: expect.stringContaining("消息没有送达") });
  const waiting = deliveriesOf(s, spec).filter(d => d.status === "pending");
  expect(waiting.some(d => d.kind === "user_message" && d.text.includes(secret))).toBe(true);
  appendBatch(s, spec, waiting);
  s.run("user", archive);
  expect(s.try("user", approve).ok).toBe(false);
  expect(s.get("workOrders", old)).toMatchObject({ status: "rejected", dotId: spec, description: secret });
  expect(s.get("workOrders", next).basedOnWorkOrderId).toBe(old);
  expect(s.state.find("agents", { dotId: spec2 })).toEqual([]);
  expect(s.pending("agent.start")).toEqual([]);
});
