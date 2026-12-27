// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { Scenario, webClient } from "../src/index.ts";

async function open() {
  const sc = await Scenario.create({ http: true, dots: [
    { name: "总管", role: "chief", charter: "统筹" }, { name: "核查", charter: "核对服务" },
  ] });
  const client = await webClient(sc);
  const chief = sc.get("dots", sc.chiefDotId!);
  const origin = { dotId: chief.id, sessionId: chief.currentSessionId };
  const item = { dotId: sc.dots["核查"]!, title: "内部标题", description: "内部材料", criteria: ["内部标准"], scope: { kind: "materials" } };
  const r = await client.post("/goals", { title: "旧目标", origin, items: [item, { ...item, dependsOn: [0] }] });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const { goalId, workOrderIds } = r.body.result as { goalId: string; workOrderIds: string[] };
  const revisions = workOrderIds.map(workOrderId => ({ workOrderId, revision: 1 }));
  return { sc, client, item, goalId, revisions, workOrderIds };
}

test("S11 owner draft survives crash, binds original session and exact vector, never restores consent", async () => {
  const setup = await open();
  let sc = setup.sc;
  try {
    const { item, goalId, client, workOrderIds, revisions } = setup;
    const draft = { goalId, revisions, questions: ["分支范围？"], items: [
      ...workOrderIds.map(registered => ({ registered })),
      { ...item, description: "待办保密样本", criteria: "条件", duty: "核查", dependsOn: [1] },
    ] };
    const path = "/goals/drafts";
    const post = async (body: object) => {
      const origin = "http://127.0.0.1:" + sc.app.http!.port;
      const r = await fetch(origin + "/api/v1" + path, { method: "POST",
        headers: { cookie: client.cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as { version: string; drafts: unknown[] } };
    };
    const save = { action: "save", draft, version: null };
    for (const bad of [{ ...draft, revisions: revisions.slice(1) }, { ...draft, items: [draft.items[0], draft.items[0], draft.items[2]] }])
      expect((await post({ ...save, draft: bad })).status).toBe(409);
    for (const bad of [{ clarifiedFor: "yes" }, { allowMerge: true }, { dependsOn: [2] }])
      expect((await post({ ...save, draft: { ...draft, items: [...draft.items.slice(0, 2), { ...draft.items[2], ...bad }] } })).status).toBe(400);
    const saved = await post(save);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await post(save)).status).toBe(409);
    const read = { action: "read", goalId, version: saved.body.version };
    const other = await webClient(sc);
    expect((await other.post(path, { ...read, commandId: undefined })).status).toBe(409);
    expect((await other.post(path, { action: "list", commandId: undefined })).body).toEqual({ drafts: [] });
    sc = await sc.restart({ crash: true, app: { port: 0 } });
    const row = sc.app.db.get<{ ciphertext: Uint8Array }>("SELECT * FROM goal_receipts WHERE request_hash GLOB 'draft:*'")!;
    expect(Buffer.from(row.ciphertext).toString()).not.toContain("待办保密样本");
    expect((await post({ action: "list" })).body.drafts).toMatchObject([{ title: "旧目标", goalId }]);
    expect((await post(read)).body).toMatchObject({ draft, stale: false });
    const updated = await post({ ...save, version: read.version });
    expect(updated.status).toBe(200);
    expect((await post({ ...read, action: "delete" })).status).toBe(409);
    const remove = { ...read, version: updated.body.version, action: "delete" };
    expect((await post(remove)).status).toBe(200);
    const copy = await post(save);
    expect(copy.status).toBe(200);
    const chief = sc.get("dots", sc.chiefDotId!);
    const peer = await webClient(sc);
    const extension = {
      conversation: { dotId: chief.id, sessionId: chief.currentSessionId }, revisions,
      consent: { chiefId: chief.id, generation: chief.contextGeneration ?? 1, confirmed: true },
      ownerGeneration: sc.get("dots", item.dotId).contextGeneration ?? 1, item, dependsOn: [workOrderIds[1]],
    };
    const pathExtend = "/goals/" + encodeURIComponent(goalId) + "/extend";
    const sent = await peer.post(pathExtend, extension);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const check = { ...read, version: copy.body.version };
    expect((await post(check)).body).toMatchObject({ draft, stale: true });
    expect((await post({ ...save, version: check.version })).status).toBe(409);
    expect((await peer.post(pathExtend, extension)).status).toBe(409);
    sc.app.db.run("UPDATE goal_receipts SET expires_ms=0 WHERE request_hash GLOB 'draft:*'");
    expect((await post({ action: "list" })).body).toEqual({ drafts: [] });
    expect(sc.app.store.find("workOrders", {})).toHaveLength(3);
    expect(sc.model.requests).toHaveLength(0);
  } finally { await sc.close(); }
});

test("S11 follow-up requires the whole closed group and carries only an owner link", async () => {
  const { sc, goalId, workOrderIds, client, item, revisions } = await open();
  try {
    const create = { title: "新目标", items: [{ ...item, description: "新要求" }], followUp: { goalId, revisions } };
    expect((await client.post("/goals", create)).status).toBe(409);
    expect((await client.post("/goals/" + encodeURIComponent(goalId) + "/control", { action: "cancel", revisions })).status).toBe(200);
    for (const vector of [revisions.slice(1), [revisions[0], revisions[0]], revisions.map(r => ({ ...r, revision: 999 }))])
      expect((await client.post("/goals", { ...create, followUp: { goalId, revisions: vector } })).status).toBe(409);
    const result = await client.post("/goals", create);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const next = sc.get("workOrders", result.body.result.workOrderIds[0]);
    expect(next.managed?.previousGoal).toEqual({ goalId, workOrderId: workOrderIds[0] });
    expect(next.managed?.goalId).not.toBe(goalId);
    expect(next.managed?.accepted).toBeUndefined();
    expect(next.managed?.coordination).toBeUndefined();
    expect(JSON.stringify(next)).not.toContain("内部材料");
    expect(sc.app.store.find("agents", {})).toHaveLength(0);
  } finally { await sc.close(); }
});
