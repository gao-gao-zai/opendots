// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { CommandBody, goalReport } from "@opendots/contracts";
import { createDot, deliveriesOf, setupA } from "./m2-a-helpers.ts";

function fixture() {
  const { s, spec, chief, projectId, rootWs } = setupA();
  const pc = createDot(s, { name: "电脑助手", charter: "盘点", allowHostAgents: true, permissionCeiling: "read_only" });
  const roster = deliveriesOf(s, chief);
  const origin = { dotId: spec, sessionId: s.get("dots", spec).currentSessionId };
  const dev = { dotId: spec, title: "修复", description: "私有开发原文", criteria: ["私有验收要求"],
    scope: { kind: "project" as const, projectId, workspaceId: rootWs } };
  const item = { dotId: pc, title: "磁盘", description: "只读盘点", criteria: ["使用量"],
    scope: { kind: "host" as const, machineId: null } };
  const consent = { chiefId: chief, generation: 1, confirmed: true as const };
  const { goalId, workOrderIds: [id] } = s.run("user", { type: "goal.create", payload: {
    title: "本周工作", items: [dev], origin, budgetUsd: 8, strictBudget: true,
  } }).result as { goalId: string; workOrderIds: [string] };
  const payload = { goalId, conversation: origin, consent, item, ownerGeneration: 1,
    revisions: [{ workOrderId: id, revision: 1 }], dependsOn: [] };
  const extend = (patch: Record<string, unknown> = {}) => CommandBody.parse({ type: "goal.extend", payload: { ...payload, ...patch } });
  return { s, goalId, spec, pc, chief, dev, item, id, payload, extend, roster };
}

it("远端手动提案仅登记，由当前总 Dot 接续；来源代次或身份失效时拒绝", () => {
  for (const channel of ["console", "telegram", "qq"] as const) {
    const { s, chief, spec, dev, item } = fixture();
    const chiefDot = s.get("dots", chief);
    const origin = { dotId: chief, sessionId: chiefDot.currentSessionId, manualItems: [0, 1],
      remotePlan: { channel, generation: chiefDot.contextGeneration ?? 1, confirmed: true as const } };
    const create = { type: "goal.create" as const, payload: { title: "手机发起", items: [dev, item], origin } };
    const command = channel === "console" ? "cmd:console:reviewed" : "cmd:bot:reviewed";
    for (const invalid of [
      { ...origin, remotePlan: { ...origin.remotePlan, generation: 0 } },
      { ...origin, remotePlan: { channel, confirmed: true } },
      { ...origin, remotePlan: { ...origin.remotePlan, generation: origin.remotePlan.generation + 1 } },
      { ...origin, sessionId: "old-session" }, { ...origin, manualItems: [0] },
      { ...origin, dotId: spec, sessionId: s.get("dots", spec).currentSessionId },
      { ...origin, resourceGeneration: 1 },
    ]) {
      const parsed = CommandBody.safeParse({ ...create, payload: { ...create.payload, origin: invalid } });
      expect(parsed.success && s.try("user", parsed.data, command).ok).toBe(false);
    }
    expect(s.try("dot", create, command).ok).toBe(false);
    expect(s.try("user", create, channel === "console" ? "cmd:bot:wrong" : "cmd:console:wrong").ok).toBe(false);
    expect(s.try("user", create).ok).toBe(false);
    const before = deliveriesOf(s, chief);
    const { workOrderIds } = s.run("user", create, command).result as { workOrderIds: string[] };
    for (const id of workOrderIds) expect(s.get("workOrders", id).managed?.coordination).toEqual({
      origin: { dotId: chief, sessionId: chiefDot.currentSessionId }, coordinatorId: chief,
      remotePlan: origin.remotePlan, consents: [],
    });
    expect(deliveriesOf(s, chief)).toEqual(before);
    expect(s.state.find("agents", {})).toHaveLength(0);
    expect(JSON.stringify(s.get("workOrders", workOrderIds[1]!))).not.toContain(dev.description);
  }
});

it("资源入口核对本人和协调者代次，随后按原单同意转交，禁止远程模拟来源", () => {
  const { s, spec, chief, dev, payload, extend } = fixture();
  const origin = { ...payload.conversation, resourceGeneration: 1 };
  const create = { type: "goal.create" as const, payload: { title: "从工作区交办", items: [dev], origin } };
  expect(s.try("user", create, "cmd:console:resource").ok).toBe(false);
  expect(s.try("user", create, "cmd:bot:resource").ok).toBe(false);
  expect(s.try("user", { ...create, payload: { ...create.payload, origin: { ...origin, resourceGeneration: 2 } } }).ok).toBe(false);
  const { goalId, workOrderIds: [id] } = s.run("user", create).result as { goalId: string; workOrderIds: [string] };
  expect(s.get("workOrders", id).managed?.coordination?.coordinatorId).toBe(spec);
  s.run("user", extend({ goalId, revisions: [{ workOrderId: id, revision: 1 }] }));
  expect(s.get("workOrders", id).managed?.coordination?.coordinatorId).toBe(chief);
  expect(s.state.find("agents", {})).toHaveLength(0);
});

it("核对期间职责或模型失效，转交与当前会话建单都重新检查候选资格", () => {
  const { s, pc, spec, extend, payload, dev } = fixture();
  s.state.applyEvent({ type: "dot.updated", payload: { ...s.get("dots", pc), compacting: true } });
  expect(s.try("user", extend())).toMatchObject({ ok: false, code: "conflict" });
  s.state.applyEvent({ type: "dot.updated", payload: { ...s.get("dots", spec), charter: "" } });
  expect(s.try("user", { type: "goal.create", payload: {
    title: "修复", origin: { ...payload.conversation, resourceGeneration: 1 }, items: [dev],
  } })).toMatchObject({ ok: false, code: "conflict" });
  s.state.applyEvent({ type: "dot.updated", payload: { ...s.get("dots", spec), model: null } });
  expect(s.try("user", { type: "goal.create", payload: {
    title: "修复", origin: payload.conversation, items: [dev],
  } })).toMatchObject({ ok: false, code: "conflict" });
  expect(s.state.find("workOrders", {})).toHaveLength(1);
});

it("只将本人明确手选的资源项按人工资格核对，标记不进入协调身份，模型与授权仍须有效", () => {
  const { s, spec, chief, dev, item } = fixture();
  const old = { ...s.get("dots", spec), charter: "" };
  s.state.applyEvent({ type: "dot.updated", payload: old });
  const origin = { dotId: chief, sessionId: s.get("dots", chief).currentSessionId };
  const create = (manualItems: number[], resource = true) => ({
    type: "goal.create" as const, payload: { title: "混合派单", items: [item, dev], origin: {
      ...origin, manualItems, ...(resource && { resourceGeneration: 1 }),
    } },
  });
  for (const invalid of [[0], [1, 1], [1, 2]]) expect(s.try("user", create(invalid)).ok).toBe(false);
  expect(s.try("user", create([1], false)).ok).toBe(false);
  expect(s.try("user", create([1]), "cmd:console:manual").ok).toBe(false);
  const { workOrderIds } = s.run("user", create([1])).result as { workOrderIds: string[] };
  expect(s.get("workOrders", workOrderIds[0]!).managed?.coordination?.origin).toEqual(origin);
  for (const invalid of [{ ...old, model: null }, { ...old, projectIds: [] }]) {
    s.state.applyEvent({ type: "dot.updated", payload: invalid });
    expect(s.try("user", create([1])).ok).toBe(false);
  }
});

it("T26 同意后保留开发单、原修订和预算，只追加一项，不转交私有内容或自动运行", () => {
  const { s, extend, spec, pc, id, chief, goalId, roster } = fixture();
  const { workOrderId } = s.run("user", extend({ dependsOn: [id] })).result as { workOrderId: string };
  const original = s.get("workOrders", id);
  const extra = s.get("workOrders", workOrderId);
  expect(original.managed).toMatchObject({ goalId, revision: 1, coordination: { coordinatorId: chief,
    origin: { dotId: spec }, consents: [{ addedOrderId: workOrderId, fromDotId: spec }] } });
  expect(extra.managed).toMatchObject({ goalId, dependsOn: [id], strictBudget: true, goalBudgetUsd: 8 });
  expect(goalReport([original, extra])?.state.total).toBe(2);
  expect(JSON.stringify(extra)).not.toContain("私有");
  expect(deliveriesOf(s, pc)).toHaveLength(0);
  expect(deliveriesOf(s, chief)).toEqual(roster);
  expect(s.state.find("agents", {})).toHaveLength(0);
  expect(s.try("user", extend())).toMatchObject({ ok: false });
  expect(s.state.find("workOrders", {})).toHaveLength(2);
});

it("T26 未同意、会话切换、越权、负责人变化和暂停均不能通过旧计划追加", () => {
  const { s, extend, id, payload, spec, item, dev, pc, chief, roster } = fixture();
  const before = s.get("workOrders", id);
  expect(CommandBody.safeParse({ type: "goal.extend", payload: { ...payload,
    consent: { ...payload.consent, confirmed: false } } }).success).toBe(false);
  expect(s.try("user", { type: "goal.create", payload: { title: "协调", origin: payload.conversation, items: [dev, item] } }).ok).toBe(false);
  for (const patch of [
    { conversation: { dotId: spec, sessionId: "old" } }, { ownerGeneration: 2 },
    { consent: { ...payload.consent, chiefId: pc } }, { dependsOn: ["another-goal"] },
    { item: { ...item, dotId: spec } },
  ]) expect(s.try("user", extend(patch))).toMatchObject({ ok: false });
  expect(s.try("dot", extend()).ok).toBe(false);
  expect(s.try("user", extend(), "cmd:bot:forbidden").ok).toBe(false);
  expect(s.get("workOrders", id)).toEqual(before);
  expect(s.state.find("workOrders", {})).toHaveLength(1);
  expect(roster).toMatchObject([{ kind: "platform_notice", status: "held" }]);
  expect(deliveriesOf(s, chief)).toEqual(roster);
  s.run("user", { type: "work_order.control", payload: { workOrderId: id, action: "pause", revision: 1 } });
  expect(s.try("user", extend()).ok).toBe(false);
  expect(s.try("user", extend({ revisions: [{ workOrderId: id, revision: 2 }] })).ok).toBe(false);
});

it("T15 版本化取消仅停止所选项及其传递依赖，普通会话收不到标题和私有材料", () => {
  const { s, spec, dev, payload } = fixture();
  const { workOrderIds } = s.run("user", { type: "goal.create", payload: {
    title: "协作", origin: payload.conversation, items: [dev, { ...dev, dependsOn: [0] }, { ...dev, dependsOn: [1] }, dev],
  } }).result as { workOrderIds: string[] };
  const revisions = workOrderIds.map(workOrderId => ({ workOrderId, revision: 1 }));
  const request = { workOrderId: workOrderIds[0]!, action: "cancel" as const, revision: 1, revisions };
  expect(s.try("user", { type: "work_order.cancel", payload: { workOrderId: request.workOrderId, reason: "旧按钮" } }))
    .toMatchObject({ ok: false, code: "forbidden" });
  for (const entry of ["bot", "console"]) {
    expect(s.try("user", { type: "work_order.control", payload: request }, "cmd:" + entry + ":cross"))
      .toMatchObject({ ok: false, code: "forbidden" });
  }
  expect(s.try("user", { type: "work_order.control", payload: { ...request, revisions: revisions.map((r, i) =>
    i === 2 ? { ...r, revision: r.revision + 1 } : r) } })).toMatchObject({ ok: false, code: "conflict" });
  expect(s.try("user", { type: "work_order.control", payload: { ...request, revisions: revisions.slice(0, 2) } }).ok).toBe(false);
  const ordinary = () => deliveriesOf(s, spec).filter(d => !d.managed && d.status !== "dropped");
  const before = ordinary();
  s.run("user", { type: "work_order.control", payload: request });
  expect(workOrderIds.map(id => s.get("workOrders", id).status)).toEqual(["canceled", "canceled", "canceled", "working"]);
  expect(ordinary()).toEqual(before);
  expect(s.try("user", { type: "work_order.control", payload: { ...request, workOrderId: workOrderIds[3]! } },
    "cmd:console:independent").ok).toBe(true);
});
