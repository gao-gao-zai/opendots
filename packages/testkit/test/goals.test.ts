// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { Scenario, webClient } from "../src/index.ts";

test("owner goal controls survive restart and reject changed, partial and stale requests atomically", async () => {
  const sc = await Scenario.create({ http: true });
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
    await sc.restart();
    client = await webClient(sc);
    expect((await client.post("/goals", create)).body).toEqual(r.body);
    expect((await client.post("/goals", { ...create, title: "另一个" })).status).toBe(409);
    const current = revisions.map(r => ({ ...r, revision: 2 }));
    expect((await client.post(path, { action: "cancel", revisions })).status).toBe(409);
    expect((await client.post(path, { action: "cancel", revisions: current })).status).toBe(200);
    for (const id of workOrderIds) expect(sc.app.store.get("workOrders", id)?.status).toBe("canceled");
  } finally {
    await sc.close();
  }
});
