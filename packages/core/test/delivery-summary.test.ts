// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { CommandBody, coordinationEvidence, taskSourceFingerprint, deliverySummaryFingerprint, type AgentTurn } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { summaryReplyCurrent, summarySourceEvidence } from "../src/handlers/delivery-summary.ts";
import { managedBinding } from "../src/managed-context.ts";
import { setupA } from "./m2-a-helpers.ts";

function fixture(open = false) {
  const { s, spec, chief } = setupA();
  const chiefDot = s.get("dots", chief), owner = s.get("dots", spec);
  const result = s.run("user", { type: "goal.create", payload: { title: "资料交付", origin: { dotId: chief, sessionId: chiefDot.currentSessionId },
    items: [{ dotId: spec, title: "核对资料", description: "private-source-body", scope: { kind: "materials" }, criteria: open ? ["可预览", "待核对"] : ["可预览"] }] } }).result as { workOrderIds: string[] };
  const id = result.workOrderIds[0]!;
  s.run("user", { type: "work_order.review", payload: { workOrderId: id, revision: 1, criterionId: "r1-c1", status: "passed", evidence: "private-proof-body" } });
  const binding = managedBinding(s.state, owner, { workOrderId: id, revision: 1 })!;
  const payload = { action: "approve_summary" as const, workOrderId: id, revision: 1, sourceSessionId: binding.sessionId,
    sourceGeneration: binding.generation, coordinatorId: chief, coordinatorSessionId: chiefDot.currentSessionId, coordinatorGeneration: 1,
    expectedVersion: 0, sourceFingerprint: deliverySummaryFingerprint(s.get("workOrders", id))!, summary: "已生成可预览资料，未对外发送", confirmed: true as const };
  const command = (patch: Record<string, unknown> = {}) => CommandBody.parse({ type: "work_order.control", payload: { ...payload, ...patch } });
  return { s, id, spec, chief, command, payload };
}

it("C30 C31：单独同意后只存最小摘要，拒绝模型、远程来源、伪造来源与确认竞争", () => {
  const { s, id, command } = fixture();
  const before = JSON.stringify(s.state.find("deliveries", {}));
  expect(s.get("workOrders", id).managed?.deliverySummary).toBeUndefined();
  expect(s.try("dot", command()).ok).toBe(false);
  expect(s.try("user", command(), "cmd:bot:summary").ok).toBe(false);
  expect(s.try("user", command(), "cmd:console:summary").ok).toBe(false);
  expect(s.try("user", command({ sourceFingerprint: "a".repeat(64) })).ok).toBe(false);
  expect(s.try("user", command({ sourceGeneration: 2 })).ok).toBe(false);
  expect(s.try("user", command({ coordinatorGeneration: 2 })).ok).toBe(false);
  expect(s.try("user", command()).ok).toBe(true);
  expect(s.try("user", command()).ok).toBe(false);
  expect(s.get("workOrders", id).managed?.deliverySummary?.summary).toContain("可预览");
  expect(JSON.stringify(s.get("workOrders", id).managed?.deliverySummary)).not.toMatch(/private-proof|private-source/);
  expect(JSON.stringify(s.state.find("deliveries", {}))).toBe(before);
});

it("C31 C33：撤销与重新确认按摘要版本串行，撤权后重新授权不复活摘要", () => {
  const { s, id, spec, command } = fixture();
  s.run("user", command());
  s.run("user", { type: "work_order.control", payload: { action: "revoke_summary", workOrderId: id, revision: 1, expectedVersion: 1 } });
  expect(s.get("workOrders", id).managed?.deliverySummary).toBeUndefined();
  expect(s.try("user", command()).ok).toBe(false);
  expect(s.try("user", command({ expectedVersion: 2 })).ok).toBe(true);
  expect(s.try("user", { type: "work_order.control", payload: { action: "revoke_summary", workOrderId: id, revision: 1, expectedVersion: 1 } }).ok).toBe(false);
  s.run("user", { type: "dot.update", payload: { dotId: spec, projectIds: [] } });
  expect(s.get("workOrders", id).managed?.deliverySummary).toBeUndefined();
  expect(s.try("user", command({ expectedVersion: 4 })).ok).toBe(false);
});


it("C31 C33：回复落库事务重新核对摘要版本、来源证据及总 Dot 授权，迟到内容不能进入投递", () => {
  const { s, id, chief, command } = fixture();
  s.run("user", command());
  const order = s.get("workOrders", id), source = order.managed!.deliverySummary!.sourceFingerprint;
  const draft = () => new Draft(s.state, { now: "2026-12-26T00:00:00Z", newId: kind => "summary-test-" + kind });
  expect(summaryReplyCurrent(draft(), order, 1, source)).toBe(true);
  const changed = { ...order, managed: { ...order.managed!, criteria: [{ ...order.managed!.criteria[0]!, evidence: "new-source" }] } };
  const d = draft(); d.update("workOrders", id, changed);
  expect(summaryReplyCurrent(d, changed, 1, source)).toBe(false);
  const revoked = draft(); revoked.update("dots", chief, { contextGeneration: 2 });
  expect(summaryReplyCurrent(revoked, order, 1, source)).toBe(false);
  expect(summaryReplyCurrent(draft(), order, 0, source)).toBe(false);
});


it("C32 C33：采用重验草案按同版本实际来源原子比对，旧依据拒绝且不产生新版本", () => {
  const { s, spec } = setupA();
  const created = s.run("user", { type: "goal.create", payload: { title: "重验来源", items: [{ dotId: spec, title: "资料核对", description: "保留原要求",
    scope: { kind: "materials" }, criteria: ["原验收"] }] } }).result as { workOrderIds: string[] };
  const id = created.workOrderIds[0]!, order = s.get("workOrders", id), source = taskSourceFingerprint(order)!;
  s.state.applyEvent({ type: "work_order.updated", payload: { ...order, managed: { ...order.managed!, criteria: [{ ...order.managed!.criteria[0]!, evidence: "同版本新结果" }] } } });
  const revise = (fingerprint: string) => ({ type: "work_order.control" as const, payload: { action: "revise" as const, workOrderId: id, revision: 1,
    expectedSourceFingerprint: fingerprint, description: order.description, criteria: ["原验收"] } });
  expect(s.try("user", revise(source))).toMatchObject({ ok: false, code: "conflict" });
  expect(s.get("workOrders", id).managed?.revision).toBe(1);
  expect(s.try("user", revise(taskSourceFingerprint(s.get("workOrders", id))!)).ok).toBe(true);
  expect(s.get("workOrders", id).managed?.criteria.map(c => c.title)).toEqual(["原验收"]);
});

it.each(["revoke", "replace", "rotate"])("C31 C33 同版摘要变化拒绝旧草案，手动修订不受限 · %s", change => {
  const { s, id, chief, command, payload } = fixture(true);
  s.run("user", command());
  const order = s.get("workOrders", id), old = taskSourceFingerprint(order, undefined, payload.summary)!;
  const revise = (expectedSourceFingerprint?: string) => ({ type: "work_order.control" as const, payload: {
    action: "revise" as const, workOrderId: id, revision: 1, expectedSourceFingerprint, description: order.description, criteria: ["可预览", "待核对"] } });
  if (change === "revoke") s.run("user", { type: "work_order.control", payload: { action: "revoke_summary", workOrderId: id, revision: 1, expectedVersion: 1 } });
  if (change === "replace") s.run("user", command({ expectedVersion: 1, summary: "新交付内容" }));
  if (change === "rotate") s.state.applyEvent({ type: "dot.updated", payload: { ...s.get("dots", chief), contextGeneration: 2 } });
  expect(s.try("user", revise(old))).toMatchObject({ ok: false, code: "conflict" });
  expect(s.get("workOrders", id).managed!.revision).toBe(1);
  expect(s.try("user", revise()).ok).toBe(true);
});

it("C45：核心落库复验与协调投影使用相同的专业 Agent 来源，审查变化拒绝旧回复", () => {
  const { s, id } = fixture(true), original = s.get("workOrders", id), head = "a".repeat(40);
  const order = { ...original, managed: { ...original.managed!, agentId: "writer" }, plan: [
    { id: "review", title: "审查", status: "blocked" as const, dependsOn: [], agentIds: ["reviewer"], notes: null, managed: { kind: "review" as const } },
  ] };
  s.state.applyEvent({ type: "work_order.updated", payload: order });
  const turns = [
    { id: "writer-turn", agentId: "writer", workOrderId: id, ordinal: 0, status: "completed", checkpointCommit: head, report: { status: "done" } },
    { id: "reader-turn", agentId: "reviewer", workOrderId: id, ordinal: 0, status: "completed", checkpointUnchangedHead: head, report: { status: "failed" } },
  ] as AgentTurn[];
  for (const turn of turns) s.state.applyEvent({ type: "agent_turn.updated", payload: turn });
  const draft = () => new Draft(s.state, { now: "2026-12-26T00:00:00Z", newId: kind => "s13-" + kind });
  const collected = summarySourceEvidence(draft(), order);
  expect(collected).toEqual(coordinationEvidence(order, turns.map(t => s.get("agentTurns", t.id)), []));
  const source = taskSourceFingerprint(order, collected)!;
  expect(summaryReplyCurrent(draft(), order, undefined, undefined, source)).toBe(true);
  s.state.applyEvent({ type: "agent_turn.updated", payload: { ...turns[1]!, checkpointUnchangedHead: "b".repeat(40) } });
  expect(summaryReplyCurrent(draft(), order, undefined, undefined, source)).toBe(false);
});
