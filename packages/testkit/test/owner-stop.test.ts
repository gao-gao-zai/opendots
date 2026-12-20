// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { Scenario, webClient } from "../src/index.ts";

test("T20 本人两个窗口在修订和断线后仍能安全暂停，重复旧暂停回执不会再次停下恢复的工作", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const first = await webClient(sc);
    const second = await webClient(sc);
    const item = { dotId: sc.dotId, title: "核对", description: "只分析", scope: { kind: "materials" }, criteria: ["来源明确"] };
    const created = await first.post("/goals", { title: "主控双窗口", items: [item] });
    expect(created.status).toBe(200);
    const [id] = created.body.result.workOrderIds as [string];
    const path = "/work-orders/" + encodeURIComponent(id) + "/control";
    const stop = { commandId: "stale-stop", revision: 1, action: "pause" };
    expect((await second.post(path, { revision: 1, action: "revise", description: "调整后", criteria: item.criteria })).status).toBe(200);
    const paused = await first.post(path, stop);
    expect(paused.body.result).toMatchObject({ revision: 3, paused: true });
    expect((await first.post(path, { revision: 1, action: "resume" })).status).toBe(409);
    expect((await second.post(path, { revision: 3, action: "resume" })).status).toBe(200);
    expect((await first.post(path, stop)).body).toEqual(paused.body);
    expect(sc.get("workOrders", id).managed).toMatchObject({ revision: 4, paused: false });
    expect((await first.post(path, { ...stop, action: "resume" })).status).toBe(409);
  } finally { await sc.close(); }
});
