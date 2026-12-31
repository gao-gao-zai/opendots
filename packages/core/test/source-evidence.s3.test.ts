// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { Command, CommandBody, evidenceControlFingerprint, goalSummary, deliverySummaryFingerprint } from "@opendots/contracts";
import { setupA } from "./m2-a-helpers.ts";
import { Draft } from "../src/draft.ts";
import { controlSourceEvidence } from "../src/handlers/source-evidence.ts";

function fixture() {
  const { s, spec } = setupA();
  const item = { dotId: spec, title: "资料核对", description: "原范围", criteria: ["核对来源"], scope: { kind: "materials" as const } };
  const created = s.run("user", { type: "goal.create", payload: { title: "交接", items: [item, { ...item, dependsOn: [0] }, item] } });
  const ids = (created.result as { workOrderIds: string[] }).workOrderIds;
  const review = (i: number) => s.run("user", { type: "work_order.review", payload: { workOrderId: ids[i]!, revision: 1,
    criterionId: "r1-c1", status: "passed", evidence: "private-proof-" + i } });
  review(0);
  const command = (action = "clear_evidence") => CommandBody.parse({ type: "work_order.control", payload: {
    action, workOrderId: ids[0]!, revision: 1, criterionId: "r1-c1", confirmed: true,
    expectedFingerprint: evidenceControlFingerprint(s.get("workOrders", ids[0]!), "r1-c1"),
  } });
  return { s, ids, review, command };
}
it.each(["clear_evidence", "expire_evidence"])("A22 A24 X04：%s 撤下来源并原子失效所有后继，独立成果保留", action => {
  const { s, ids, review, command } = fixture();
  review(1); review(2);
  const oldShare = CommandBody.parse({ type: "work_order.control", payload: { action: "share", workOrderId: ids[1], revision: 1,
    source: { workOrderId: ids[0], revision: 1, criterionId: "r1-c1" }, summary: "允许共享的摘要", confirmed: true,
    dotId: s.get("workOrders", ids[1]!).dotId, generation: 1 } });
  const body = command(action);
  expect(s.try("user", body).ok).toBe(true);
  const source = s.get("workOrders", ids[0]!), target = s.get("workOrders", ids[1]!);
  expect(source.status).toBe("completed");
  expect(source.managed!.criteria[0]!.status).toBe("passed");
  expect(source.managed!.criteria[0]).toHaveProperty(action === "clear_evidence" ? "evidenceClearedAt" : "evidenceExpiredAt");
  if (action === "clear_evidence") expect(source.managed!.criteria[0]!.evidence).toBeUndefined();
  expect(target).toMatchObject({ status: "working", managed: { revision: 2, paused: true, inputs: [] } });
  expect(target.managed!.blockedBy).toBeTruthy();
  expect(s.get("workOrders", ids[2]!).status).toBe("completed");
  expect(goalSummary(ids.map(id => s.get("workOrders", id))).completed).toBe(1);
  expect(deliverySummaryFingerprint(source)).toBeNull();
  expect(s.try("user", oldShare).ok).toBe(false);
  expect(s.try("user", body).ok).toBe(false);
  expect(s.get("workOrders", ids[1]!).managed!.revision).toBe(2);
});
it("A22 X04：同版新证据使旧预览失效，失败控制无状态变化", () => {
  const { s, ids, command } = fixture(), body = command();
  const o = s.get("workOrders", ids[0]!);
  s.state.applyEvent({ type: "work_order.updated", payload: { ...o, managed: { ...o.managed!, criteria: [{ ...o.managed!.criteria[0]!, evidence: "new-proof" }] } } });
  expect(s.try("user", body)).toMatchObject({ ok: false, code: "conflict" });
  expect(s.get("workOrders", ids[0]!).managed!.criteria[0]!.evidence).toBe("new-proof");
  expect(s.get("workOrders", ids[1]!).managed!.revision).toBe(1);
});
it("主控证据控制拒绝 Agent、bot、私网及经令牌转换的 user，不公开材料", () => {
  const { s, ids, command } = fixture(), body = command();
  expect(s.try("dot", body).ok).toBe(false);
  expect(s.try("runtime", body).ok).toBe(false);
  expect(s.try("user", body, "cmd:bot:lost-proof").ok).toBe(false);
  expect(s.try("user", body, "cmd:console:lost-proof").ok).toBe(false);
  const d = new Draft(s.state, { now: s.now, newId: kind => "unused-" + kind });
  d.viaClient = { tokenId: "external", name: "script" };
  const cmd = Command.parse({ actor: "user", commandId: "cmd:external", issuedAt: s.now, body });
  if (body.type !== "work_order.control" || (body.payload.action !== "clear_evidence" && body.payload.action !== "expire_evidence")) throw new Error("bad fixture");
  const payload = body.payload;
  expect(() => controlSourceEvidence(d, cmd, payload)).toThrow(/主控/);
  expect(s.get("workOrders", ids[0]!).managed!.criteria[0]!.evidence).toBe("private-proof-0");
});


it("X04：可办理的未接单交接预览在来源撤下后失败，不产生共享副本或新执行", () => {
  const { s, ids, command } = fixture();
  const target = s.get("workOrders", ids[1]!);
  expect(target.managed!.accepted).toBeUndefined();
  expect(target.managed!.criteria.every(c => c.status === "pending")).toBe(true);
  const approval = CommandBody.parse({ type: "work_order.control", payload: { action: "share", workOrderId: target.id, revision: 1,
    source: { workOrderId: ids[0]!, revision: 1, criterionId: "r1-c1" }, summary: "已核对来源，待接手者进一步判断", confirmed: true,
    dotId: target.dotId, generation: 1 } });
  s.run("user", command("expire_evidence"));
  expect(s.try("user", approval)).toMatchObject({ ok: false, code: "conflict" });
  expect(s.get("workOrders", ids[1]!).managed!.inputs).toEqual([]);
  expect(s.pending("agent.start")).toHaveLength(0);
});

it("S3 two parallel dependencies converging on one delivery invalidate that delivery exactly once", () => {
  const { s, spec } = setupA();
  const item = { dotId: spec, title: "来源", description: "核对", criteria: ["来源可靠"], scope: { kind: "materials" as const } };
  const created = s.run("user", { type: "goal.create", payload: { title: "并行审核后汇总", items: [
    item, { ...item, title: "左路", dependsOn: [0] }, { ...item, title: "右路", dependsOn: [0] },
    { ...item, title: "汇总", dependsOn: [1, 2] }, { ...item, title: "独立事项" },
  ] } });
  const ids = (created.result as { workOrderIds: string[] }).workOrderIds;
  const id = ids[0]!;
  s.run("user", { type: "work_order.review", payload: { workOrderId: id, revision: 1,
    criterionId: "r1-c1", status: "passed", evidence: "来源核实" } });
  const change = s.run("user", CommandBody.parse({ type: "work_order.control", payload: {
    action: "expire_evidence", workOrderId: id, revision: 1, criterionId: "r1-c1", confirmed: true,
    expectedFingerprint: evidenceControlFingerprint(s.get("workOrders", id), "r1-c1"),
  } }));
  const { affected } = change.result as { affected: string[] };
  expect(affected.sort()).toEqual(ids.slice(1, 4).sort());
  for (const downstream of affected) {
    const current = s.get("workOrders", downstream).managed!;
    expect(current.revision, downstream).toBe(2);
    expect(current.history).toHaveLength(1);
    expect(current.paused).toBe(true);
  }
  expect(s.get("workOrders", ids[4]!).managed).toMatchObject({ revision: 1, paused: false });
});
