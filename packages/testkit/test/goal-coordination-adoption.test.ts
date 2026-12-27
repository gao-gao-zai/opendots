// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from "vitest";
import { Command } from "@opendots/contracts";
import { Scenario, webClient, fauxAssistantMessage, fauxToolCall } from "../src/index.ts";

async function fixture(tool: "goal_propose" | "goal_draft" = "goal_propose") {
  const sc = await Scenario.create({ http: true, dots: [
    { name: "总管", role: "chief", charter: "统筹" }, { name: "核对", charter: "核对资料" },
  ] });
  const client = await webClient(sc);
  const chief = sc.get("dots", sc.chiefDotId!);
  const origin = { dotId: chief.id, sessionId: chief.currentSessionId };
  const item = { dotId: sc.dots["核对"], title: "调查", description: "保留原禁止事项：不删除、不发布",
    criteria: ["有可复核来源"], scope: { kind: "materials" } };
  const created = await client.post("/goals", { title: "原目标", origin, items: [item, { ...item, title: "说明", dependsOn: [0] }] });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const ids = created.body.result.workOrderIds as string[];
  const request = { commandId: crypto.randomUUID(), goalId: created.body.result.goalId, origin,
    generation: chief.contextGeneration ?? 1, revisions: ids.map(workOrderId => ({ workOrderId, revision: 1 })),
    prompt: "请草拟协调变更，待本人核对" };
  const args: Parameters<typeof fauxToolCall>[1] = tool === "goal_propose" ? { item: 1, proposal: "追加核对来源日期", reason: "避免使用旧资料" } :
    { additions: [{ title: "整理索引", criterion: "每项可找到出处" }, { title: "列明限制", criterion: "保留未知项" }] };
  sc.model.script(fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }));
  const planned = await client.post("/goals/coordinate", request);
  expect(planned.status, JSON.stringify(planned.body)).toBe(200);
  const edit = { workOrderId: ids[0]!, revision: 1, description: item.description + "\n本人编辑：核对日期，不扩大权限",
    criteria: item.criteria };
  const adopt = (change: Record<string, unknown> = { kind: "revise", payload: edit }, extra = {}) =>
    client.post("/goals/coordinate/adopt", { commandId: crypto.randomUUID(), request, basis: planned.body.basis,
      confirmed: true, change, ...extra });
  return { sc, client, request, ids, planned, edit, adopt, item, chief };
}

test("C57 可采用修订绑定原目标；编辑后复用原修订，无自动执行；换请求编号不能二次采用", async () => {
  const f = await fixture();
  try {
    expect(f.planned.body.draft).toMatchObject({ kind: "revise", workOrderId: f.ids[0], revision: 1 });
    expect(f.sc.get("workOrders", f.ids[0]!).managed!.revision).toBe(1);
    expect((await f.adopt(undefined, { confirmed: false })).status).toBe(400);
    const wrong = { kind: "revise", payload: { ...f.edit, workOrderId: f.ids[1] } };
    expect((await f.adopt(wrong)).status).toBe(409);
    const applied = await f.adopt();
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const current = f.sc.get("workOrders", f.ids[0]!);
    expect(current).toMatchObject({ description: f.edit.description, managed: { revision: 2 } });
    expect(current.managed!.history[0]!.description).toBe(f.item.description);
    expect((await f.adopt()).body.result).toEqual(applied.body.result);
    expect((await f.adopt({ kind: "revise", payload: { ...f.edit, description: "换内容重放" } })).status).toBe(409);
    expect(f.sc.get("workOrders", f.ids[0]!).managed!.revision).toBe(2);
    expect(f.sc.app.store.find("agents", {})).toHaveLength(0);
    expect(f.sc.model.requests).toHaveLength(1);
  } finally { await f.sc.close(); }
});

test("C58 追加草案由本人选负责人、范围与依赖；只登记一项，其余草案不能重放", async () => {
  const f = await fixture("goal_draft");
  try {
    expect(f.planned.body.draft.additions).toHaveLength(2);
    expect(f.sc.app.store.find("workOrders", {})).toHaveLength(2);
    const payload = { goalId: f.request.goalId, conversation: f.request.origin,
      consent: { chiefId: f.chief.id, generation: f.request.generation, confirmed: true },
      revisions: f.request.revisions, ownerGeneration: 1, dependsOn: [f.ids[0]],
      item: { ...f.item, title: "本人改名的索引", description: "只整理本人选定资料，不发布" } };
    const change = { kind: "extend", index: 0, payload };
    const applied = await f.adopt(change);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(f.sc.app.store.find("workOrders", {})).toHaveLength(3);
    const added = f.sc.get("workOrders", applied.body.result.workOrderId);
    expect(added).toMatchObject({ description: payload.item.description, managed: { dependsOn: [f.ids[0]] } });
    expect((await f.adopt(change)).status).toBe(200);
    expect((await f.adopt({ ...change, index: 1, payload: { ...payload, item: { ...payload.item, title: "第二项" } } })).status).toBe(409);
    expect(f.sc.app.store.find("workOrders", {})).toHaveLength(3);
    expect(f.sc.app.store.find("agents", {})).toHaveLength(0);
    expect(f.sc.model.requests).toHaveLength(1);
  } finally { await f.sc.close(); }
});

test("C57 C58 原回执拒绝其他会话、过期、同版依据变化、成员变化和版本变化", async () => {
  for (const invalidation of ["session", "expiry", "evidence", "members", "revision"] as const) {
    const f = await fixture();
    try {
      if (invalidation === "session") {
        const other = await webClient(f.sc);
        const denied = await other.post("/goals/coordinate/adopt", { commandId: crypto.randomUUID(),
          request: f.request, basis: f.planned.body.basis, confirmed: true, change: { kind: "revise", payload: f.edit } });
        expect(denied.status).toBe(409);
        continue;
      }
      if (invalidation === "expiry") await f.sc.advance(180_001);
      if (invalidation === "revision") {
        const r = await f.client.post("/work-orders/" + f.ids[0] + "/control", { revision: 1, action: "pause" });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      if (invalidation === "evidence") {
        const wo = f.sc.get("workOrders", f.ids[0]!);
        const r = await f.client.post("/work-orders/" + wo.id + "/review", {
          revision: 1, criterionId: wo.managed!.criteria[0]!.id, status: "pending", evidence: "同版新增核对依据" });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(f.sc.get("workOrders", wo.id).managed!.revision).toBe(1);
      }
      if (invalidation === "members") {
        const r = await f.client.post("/goals/" + f.request.goalId + "/extend", {
          conversation: f.request.origin, consent: { chiefId: f.chief.id, generation: f.request.generation, confirmed: true },
          revisions: f.request.revisions, ownerGeneration: 1, item: f.item, dependsOn: [] });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      expect((await f.adopt()).status).not.toBe(200);
      expect(f.sc.app.store.find("agents", {})).toHaveLength(0);
      expect(f.sc.model.requests).toHaveLength(1);
    } finally { await f.sc.close(); }
  }
});

test("C57 C58 入队后依据变化仍拒绝采用，不把预检当成事务授权", async () => {
  const f = await fixture();
  const bus = f.sc.app.bus;
  const original = bus.submitGuarded.bind(bus);
  const spy = vi.spyOn(bus, "submitGuarded").mockImplementation(async (cmd, guard) => {
    if (cmd.commandId.startsWith("cmd:goal-coordination-adopt:")) {
      await original(Command.parse({ commandId: "cmd:test:change-before-adopt", actor: "user",
        issuedAt: f.sc.clock!.now(), body: { type: "work_order.control",
          payload: { workOrderId: f.ids[0], revision: 1, action: "pause" } } }));
    }
    return original(cmd, guard);
  });
  try {
    const result = await f.adopt();
    expect(result.status).not.toBe(200);
    expect(f.sc.get("workOrders", f.ids[0]!).description).toBe(f.item.description);
    expect(f.sc.app.store.find("agents", {})).toHaveLength(0);
  } finally { spy.mockRestore(); await f.sc.close(); }
});
