// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { investigationContinuation, taskInvestigation } from "@opendots/contracts";
import { setupA } from "./m2-a-helpers.ts";

function fixture() {
  const { s, spec } = setupA();
  const { workOrderIds: [id] } = s.run("user", { type: "goal.create", payload: { title: "失败接续", items: [{
    dotId: spec, title: "原项", description: "禁止联网、删除与发布", criteria: ["有可回看的依据"], scope: { kind: "materials" },
  }] } }).result as { workOrderIds: [string] };
  s.run("user", { type: "work_order.review", payload: { workOrderId: id, revision: 1,
    criterionId: "r1-c1", status: "failed", evidence: "原产物与 case-12 的版本不符" } });
  const order = s.get("workOrders", id);
  const draft = investigationContinuation(order, undefined, { sourceFingerprint: taskInvestigation(order)!.sourceFingerprint,
    fact: "已核对旧夹具版本不匹配", evidence: "case-12 与本版 tree-42 核对记录", action: "仅修正夹具并预览复验",
    unknowns: "无未核实原动作；新增执行仍未批准", confirmed: true, constraintsReviewed: true, costsReviewed: true })!;
  return { s, id, draft };
}

it.each(["blank", "no-evidence", "drop-original", "drop-criterion"])("S3 old investigation payload cannot reset a failed item without review material (%s)", variant => {
  const { s, id, draft } = fixture();
  const payload = { action: "revise" as const, ...draft };
  if (variant === "blank") payload.description = payload.description.replace("已核对旧夹具版本不匹配", "   ");
  if (variant === "no-evidence") payload.description = payload.description.replace("case-12 与本版 tree-42 核对记录", "无新增证据");
  if (variant === "drop-original") payload.description = "只有新的要求";
  if (variant === "drop-criterion") payload.criteria = ["新的验收"];
  expect(s.try("user", { type: "work_order.control", payload })).toMatchObject({ ok: false, code: "conflict" });
  expect(s.get("workOrders", id).managed).toMatchObject({ revision: 1, criteria: [{ status: "failed" }] });
  expect(s.state.find("agents", {})).toHaveLength(0);
  expect(s.pending("agent.start")).toHaveLength(0);
});

it("S3 a valid owner investigation revision retains restrictions without authorizing another round", () => {
  const { s, id, draft } = fixture();
  s.run("user", { type: "work_order.control", payload: { action: "revise", ...draft } });
  expect(s.get("workOrders", id)).toMatchObject({ description: expect.stringContaining("禁止联网、删除与发布"),
    managed: { revision: 2 } });
  expect(s.state.find("agents", {})).toHaveLength(0);
  expect(s.pending("agent.start")).toHaveLength(0);
  expect(s.pending("agent.send")).toHaveLength(0);
});
