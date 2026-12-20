// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { Scenario, webClient, fauxAssistantMessage } from "../src/index.ts";

test("owner goal controls survive restart and reject changed, partial and stale requests atomically", async () => {
  let sc = await Scenario.create({ http: true });
  try {
    let client = await webClient(sc);
    const item = { dotId: sc.dotId, title: "范围", description: "列出事实", scope: { kind: "materials" }, criteria: ["已核实"] };
    const create = { commandId: "create-goal", title: "整体", items: [item, { ...item, title: "方案", dependsOn: [0] }] };
    const r = await client.post("/goals", create);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { goalId, workOrderIds } = r.body.result as { goalId: string, workOrderIds: string[] };
    const path = `/goals/${encodeURIComponent(goalId)}/control`;
    const revisions = workOrderIds.map(workOrderId => ({ workOrderId, revision: 1 }));
    const pause = { action: "pause", revisions };
    expect((await client.post(path, { ...pause, revisions: revisions.slice(1) })).status).toBe(409);
    expect((await client.post(path, { ...pause, revisions: [revisions[0], { ...revisions[1], revision: 2 }] })).status).toBe(409);
    expect(sc.app.store.get("workOrders", workOrderIds[0]!)?.managed?.paused).toBe(false);
    expect((await client.post(path, pause)).status).toBe(200);
    sc = await sc.restart({ app: { port: 0, hostEnv: { ...sc.hostEnv, OPENDOTS_DISABLE_NEW_GOALS: "1" } } });
    client = await webClient(sc);
    expect((await client.post("/goals", create)).body).toEqual(r.body);
    expect((await client.post("/goals", { ...create, title: "另一个" })).status).toBe(409);
    const denied = await client.post("/goals", { ...create, commandId: "after-maintenance" });
    expect(denied.status).toBe(409);
    expect(JSON.stringify(denied.body)).toContain("关闭新目标入口");
    const before = sc.model.requests.length;
    const preview = await client.post("/goals/preview", { prompt: "核查一下" });
    expect(preview.status).toBe(409);
    expect(JSON.stringify(preview.body)).toContain("未请求模型");
    expect(sc.model.requests.length).toBe(before);
    expect(sc.app.store.find("workOrders", {})).toHaveLength(2);
    const current = revisions.map(r => ({ ...r, revision: 2 }));
    expect((await client.post(path, { action: "cancel", revisions })).status).toBe(409);
    expect((await client.post(path, { action: "cancel", revisions: current })).status).toBe(200);
    for (const id of workOrderIds) expect(sc.app.store.get("workOrders", id)?.status).toBe("canceled");
  } finally {
    await sc.close();
  }
});

test("chief suggests only eligible specialists without tools, old messages or work order creation", async () => {
  const sc = await Scenario.create({ http: true, dots: [{ name: "总管", role: "chief", charter: "统筹" },
    { name: "未补职责的旧助手" }, { name: "后端", charter: "核对服务" }] });
  try {
    const client = await webClient(sc);
    const item = { title: "准备", description: "核对清单", criteria: ["有出处"], dependsOn: [], candidate: 0 };
    const answer = { title: "核查", items: [item, { ...item, candidate: 101, dependsOn: [0] }], questions: [] };
    sc.model.script(fauxAssistantMessage(JSON.stringify(answer)), fauxAssistantMessage("无效输出"));
    const input = { prompt: "核查一下", scope: { kind: "materials" } };
    const r = await client.post("/goals/preview", input);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items[0].dotId).toBe(sc.dots["后端"]);
    expect(JSON.stringify(sc.model.requests.at(-1)?.messages)).not.toContain("未补职责的旧助手");
    expect(r.body.items[1].dotId).toBeNull();
    expect((await client.post("/goals/preview", input)).status).toBe(409);
    expect(sc.app.store.find("workOrders", {})).toHaveLength(0);
    expect(sc.app.store.find("dotTurns", { dotId: sc.chiefDotId }).filter(t => t.purpose === "goal_preview" && t.endedAt)).toHaveLength(2);
    expect(sc.model.requests.at(-1)?.messages.map(m => m.role)).toEqual(["system", "user"]);
    expect(sc.model.requests.at(-1)).not.toHaveProperty("tools.0");
  } finally { await sc.close(); }
});
