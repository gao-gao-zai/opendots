// SPDX-License-Identifier: GPL-3.0-or-later
import { deliverySummaryFingerprint } from "@opendots/contracts";
import { managedBinding } from "@opendots/core";
import { afterEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { ChiefRequest, chiefActions } from "./chief-tools.ts";

let db: Db | undefined;
afterEach(() => { db?.close(); db = undefined; });
function setup() {
  db = openDatabase(":memory:");
  const store = new SqliteStore(db), projector = new Projector(db);
  const chief = fx.dot({ id: "chief", role: "chief", currentSessionId: "chief-session" });
  const worker = fx.dot({ id: "worker", projectIds: ["p"] });
  projector.upsert("dots", chief); projector.upsert("dots", worker);
  projector.upsert("projects", fx.project({ id: "p" }));
  const origin = { dotId: chief.id, sessionId: chief.currentSessionId };
  const order = fx.workOrder({ id: "a", dotId: worker.id, title: "项目修复", managed: { goalId: "g", goalTitle: "目标", revision: 1,
    scope: { kind: "project", projectId: "p" }, members: ["a", "b"], dependsOn: [], paused: false, history: [],
    coordination: { origin, coordinatorId: chief.id, consents: [] }, criteria: [{ id: "c", title: "回归", status: "failed" }] } });
  const downstream = { ...order, id: "b", title: "说明草稿", managed: { ...order.managed!, dependsOn: ["a"],
    criteria: [{ id: "c", title: "说明可预览", status: "pending" as const }] } };
  projector.upsert("workOrders", order); projector.upsert("workOrders", downstream);
  const req = ChiefRequest.parse({ goalId: "g", origin, generation: 1, commandId: "00000000-0000-4000-8000-000000000001",
    revisions: [{ workOrderId: "a", revision: 1 }, { workOrderId: "b", revision: 1 }], prompt: "汇总并说明下一步" });
  return { store, projector, order, worker, chief, req };
}

it("总 Dot 汇总失败、阻塞、依赖和下一步，保持无命令副作用，暂停状态仍可解释", () => {
  const { store, projector, order, req } = setup();
  const before = JSON.stringify(store.find("workOrders", {}));
  const actions = chiefActions(store, req);
  expect(actions.invoke("goal_current", {})).toMatch(/前置未就绪/);
  expect(actions.invoke("goal_summary", {})).toMatch(/未通过.*回归/s);
  expect(actions.invoke("goal_summary", {})).toContain("下一步");
  expect(JSON.stringify(store.find("workOrders", {}))).toBe(before);
  projector.upsert("workOrders", { ...order, managed: { ...order.managed!, paused: true } });
  expect(() => actions.invoke("goal_current", {})).toThrow();
  expect(chiefActions(store, req).invoke("goal_summary", {})).toContain("下一步");
});

it("旧目标快照、授权撤回和不完整目录不能用于汇总，未授权证据正文不被返回", () => {
  const { store, projector, order, worker, req } = setup();
  const actions = chiefActions(store, req);
  projector.upsert("workOrders", { ...order, managed: { ...order.managed!, criteria: [
    { id: "c", title: "回归", status: "failed", evidence: "private-evidence-body" },
  ] } });
  expect(() => actions.invoke("goal_summary", {})).toThrow();
  expect(chiefActions(store, req).invoke("goal_summary", {})).not.toContain("private-evidence-body");
  expect(() => chiefActions(store, { ...req, revisions: req.revisions.slice(0, 1) })).toThrow();
  projector.upsert("dots", { ...worker, projectIds: [] });
  expect(() => chiefActions(store, req)).toThrow();
});


it("总 Dot 诊断给出失败事实与下游接续，正文不外泄且不自动启动任何操作", () => {
  const { store, req, projector, order } = setup();
  projector.upsert("workOrders", { ...order, managed: { ...order.managed!, criteria: [
    { id: "c", title: "回归", status: "failed", evidence: "private-original-report" },
  ] } });
  const before = JSON.stringify(store.find("workOrders", {}));
  const result = chiefActions(store, req).invoke("goal_diagnose", {});
  expect(result).toContain("有失败记录");
  expect(result).toContain("涉及下游 · 第 2 项");
  expect(result).toContain("先保留等待，修订或重验后重新确认交接");
  expect(result).not.toContain("private-original-report");
  expect(JSON.stringify(store.find("workOrders", {}))).toBe(before);
});


it("C30 C31：总 Dot 同状态不同成果得到不同获准摘要，未同意、撤销、来源变化和撤权均无正文", () => {
  const { store, projector, order, worker, chief, req } = setup();
  const binding = managedBinding(store, worker, { workOrderId: order.id, revision: 1 })!;
  const source = { ...order, managed: { ...order.managed!, criteria: [{ id: "c", title: "回归", status: "failed" as const,
    source: "owner" as const, reviewedAt: "now", evidence: "private-report-body" }] } };
  const summary = (text: string, version: number, proofText = "private-report-body") => {
    const proof = { ...source, managed: { ...source.managed!, criteria: source.managed!.criteria.map(c => ({ ...c, evidence: proofText })) } };
    return { ...proof, managed: { ...proof.managed!, deliverySummaryVersion: version,
      deliverySummary: { version, summary: text, approvedAt: "now", sourceFingerprint: deliverySummaryFingerprint(proof)!,
        sourceSessionId: binding.sessionId, sourceGeneration: 1, coordinatorId: chief.id,
        coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: 1 } } };
  };
  projector.upsert("workOrders", source);
  expect(chiefActions(store, req).items[0]!.deliverySummary).toBeUndefined();
  projector.upsert("workOrders", summary("导出修复草案可用，回归仍失败", 1));
  const first = chiefActions(store, req);
  expect(first.items[0]!.deliverySummary).toContain("导出修复草案");
  expect(JSON.stringify(first.items)).not.toContain("private-report-body");
  projector.upsert("workOrders", summary("迁移草案已准备，回归仍失败", 2, "private-other-artifact-body"));
  expect(() => first.invoke("goal_summary", {})).toThrow();
  expect(chiefActions(store, req).items[0]!.deliverySummary).toContain("迁移草案");
  expect(chiefActions(store, req).items[0]!.status).toBe(first.items[0]!.status);
  expect(JSON.stringify(chiefActions(store, req).items)).not.toContain("private-other-artifact-body");
  expect(chiefActions(store, req).invoke("goal_summary", {})).toContain("迁移草案");
  projector.upsert("workOrders", { ...source, managed: { ...source.managed!, deliverySummaryVersion: 3 } });
  expect(chiefActions(store, req).items[0]!.deliverySummary).toBeUndefined();
  projector.upsert("workOrders", summary("结果可预览", 4));
  projector.upsert("dots", { ...worker, contextGeneration: 2 });
  expect(chiefActions(store, req).items[0]!.deliverySummary).toBeUndefined();
  projector.upsert("dots", { ...worker, projectIds: [] });
  expect(() => chiefActions(store, req)).toThrow();
});

it("C45 C46：总 Dot 以同产物冲突和本版改口游标汇总，独立审查变化使旧汇总失效", () => {
  const { store, projector, order, req } = setup();
  const head = "a".repeat(40);
  const revised = { ...order, plan: [{ id: "review", title: "审查", status: "blocked" as const,
    agentIds: ["reviewer"], dependsOn: [], notes: null, managed: { kind: "review" as const } }], managed: {
    ...order.managed!, revision: 4, agentId: "writer", scope: { kind: "project" as const, projectId: "p", workspaceId: "ws" },
    history: [1, 2, 3].map(revision => ({ revision, description: "private-old-version-" + revision,
      changedAt: "2026-11-15T00:00:00Z", criteria: order.managed!.criteria })),
  } };
  projector.upsert("workspaces", fx.workspace({ id: "ws", projectId: "p" }));
  projector.upsert("workOrders", revised);
  projector.upsert("agents", fx.agent({ id: "writer", dotId: order.dotId, workOrderId: order.id, workspaceId: "ws" }));
  projector.upsert("agentTurns", fx.agentTurn({ id: "writer-turn", agentId: "writer", workOrderId: order.id,
    status: "completed", checkpointCommit: head, report: { status: "done", summary: "private-writer", changes: "", openIssues: "", decisionsNeeded: "" } }));
  const review = fx.agentTurn({ id: "review-turn", agentId: "reviewer", workOrderId: order.id,
    status: "completed", checkpointUnchangedHead: head, report: { status: "failed", summary: "private-reviewer", changes: "", openIssues: "", decisionsNeeded: "" } });
  projector.upsert("agentTurns", review);
  const revisedReq = { ...req, revisions: [{ workOrderId: "a", revision: 4 }, { workOrderId: "b", revision: 1 }] };
  const actions = chiefActions(store, revisedReq);
  expect(actions.items[0]!.diagnosis.comparisons?.[0]?.verdict).toBe("conflict");
  expect(actions.items[0]!.continuation.previousVersions).toHaveLength(3);
  expect(JSON.stringify(actions.items)).not.toContain("private-");
  const result = actions.invoke("goal_summary", {});
  expect(result).toContain("结论冲突");
  expect(result).toContain("3 个旧版");
  expect(result).not.toContain("private-");
  projector.upsert("agentTurns", { ...review, checkpointUnchangedHead: "b".repeat(40) });
  expect(() => actions.invoke("goal_summary", {})).toThrow();
  expect(chiefActions(store, revisedReq).items[0]!.diagnosis.comparisons?.[0]?.verdict).toBe("unverified");
});
