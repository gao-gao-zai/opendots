// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { investigationContinuation, taskInvestigation } from "@opendots/contracts";
import { setupA } from "./m2-a-helpers.ts";

function fixture() {
  const { s, spec } = setupA();
  const { workOrderIds: [id] } = s.run("user", { type: "goal.create", payload: { title: "调查接续", items: [{
    dotId: spec, title: "核对", description: "禁止联网、删除与发布", criteria: ["有可回看的依据"], scope: { kind: "materials" },
  }] } }).result as { workOrderIds: [string] };
  s.run("user", { type: "work_order.review", payload: { workOrderId: id, revision: 1,
    criterionId: "r1-c1", status: "failed", evidence: "发现记录编号与原产物不符" } });
  const order = s.get("workOrders", id), sourceFingerprint = taskInvestigation(order)!.sourceFingerprint;
  const draft = investigationContinuation(order, undefined, { sourceFingerprint, fact: "已核对旧夹具版本不匹配",
    evidence: "原记录 case-12 与本版产物", action: "仅修正夹具并预览复验", unknowns: "无未核实原动作；新增执行仍未批准",
    confirmed: true, constraintsReviewed: true, costsReviewed: true })!;
  return { s, order, id, command: { type: "work_order.control" as const, payload: { action: "revise" as const, ...draft } } };
}

it("C76 explicit local owner revision saves facts and all restrictions, without dispatching or approving fees", () => {
  const { s, id, order, command } = fixture();
  expect(command.payload.description).toContain(order.description);
  const result = s.run("user", command);
  expect(result.result).toMatchObject({ workOrderId: id, revision: 2 });
  const current = s.get("workOrders", id);
  expect(current.description).toContain("case-12");
  expect(current.managed!.criteria.map(c => [c.title, c.status])).toEqual([["有可回看的依据", "pending"]]);
  expect(current.managed!.accepted).toBeUndefined();
  expect(current.managed!.inputs).toBeUndefined();
  expect(s.state.find("agents", {})).toHaveLength(0);
  expect(result.effects.some(e => ["agent.start", "dot.turn"].includes(e.body.type))).toBe(false);
});

it("C76 a same-version budget or strategy change rejects saved investigation material inside the transaction", () => {
  for (const field of ["budget", "executionPolicy"] as const) {
    const { s, id, order, command } = fixture();
    const changed = field === "budget" ? { ...order, budget: { ...order.budget, costUsd: 10 } } :
      { ...order, executionPolicy: { ...order.executionPolicy, strategy: "workflow" as const } };
    s.state.applyEvent({ type: "work_order.updated", payload: changed });
    expect(s.try("user", command)).toMatchObject({ ok: false, code: "conflict" });
    expect(s.get("workOrders", id).managed!.revision).toBe(1);
    expect(s.state.find("agents", {})).toHaveLength(0);
  }
});

it("C76 old fingerprints and remote or model callers cannot reuse the local owner continuation path", () => {
  const { s, command } = fixture();
  expect(s.try("user", { ...command, payload: { ...command.payload, expectedInvestigationFingerprint: "0".repeat(64) } }))
    .toMatchObject({ ok: false, code: "conflict" });
  for (const id of ["cmd:console:continuation", "cmd:bot:continuation"])
    expect(s.try("user", command, id).ok).toBe(false);
  expect(s.try("dot", command).ok).toBe(false);
});
