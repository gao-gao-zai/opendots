// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { Draft, localDate, type CostParts } from "@opendots/core";
import type { WorkOrderDetail } from "@opendots/contracts";
import { fx } from "../store/fixtures.ts";
import { makeHarness, T0 } from "./test-helpers.ts";

type SourceCost = CostParts & { source: string; totalUsd: number };
type PeriodCost = CostParts & { totalUsd: number; unpricedAgentTurns: number; unpricedReviews: number; bySource: SourceCost[] };
type CostSummary<Row> = { totalUsd: number; unpricedAgentTurns: number; unpricedReviews: number; items: Row[] };

describe("自动审核费用读接口", () => {
  it("Dot、任务单、平台和来源合计包括审核，无 Dot 的审核独立列在平台汇总", async () => {
    const h = await makeHarness();
    const now = h.clock.now();
    const draft = new Draft(h.store, { now, newId: () => "unused" });
    draft.put("dots", fx.dot());
    draft.put("workOrders", fx.workOrder());
    for (const [id, dotId, costUsd] of [["req_dot", "dot_1", 0.2], ["req_unowned", null, 0.3], ["req_unknown", "dot_1", null]] as const) {
      draft.put("requests", fx.request({ id, dotId, autoReview: {
        status: "manual", model: fx.dot().model!, policyHash: "p", requestHash: "r", requestedAt: now, startedAt: now, completedAt: now,
        workOrderId: "wo_1", reason: "test", usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, costUsd },
      } }));
    }
    h.store.apply(draft.output(), "cmd:review-cost", now);
    const dot = await (await h.request("GET", "/api/v1/dots/dot_1/costs")).json() as { today: PeriodCost };
    expect(dot.today).toMatchObject({ review: 0.2, agents: 0, self: 0, totalUsd: 0.2, unpricedAgentTurns: 0, unpricedReviews: 1 });
    expect(dot.today.bySource).toEqual([expect.objectContaining({ source: "measured", review: 0.2, totalUsd: 0.2 })]);
    const order = await (await h.request("GET", "/api/v1/work-orders/wo_1")).json() as WorkOrderDetail;
    expect(order.cost).toEqual({ reviewUsd: 0.5, agentsUsd: 0, infoUsd: 0, totalUsd: 0.5 });
    const costs = await (await h.request("GET", "/api/v1/costs")).json() as CostSummary<CostParts & { dotId: string | null; totalUsd: number }>;
    expect(costs).toMatchObject({ totalUsd: 0.5, unpricedReviews: 1, unpricedAgentTurns: 0 });
    expect(costs.items).toEqual([
      expect.objectContaining({ dotId: "dot_1", review: 0.2, totalUsd: 0.2 }),
      expect.objectContaining({ dotId: null, review: 0.3, agents: 0, totalUsd: 0.3 }),
    ]);
    const sources = await (await h.request("GET", "/api/v1/costs?groupBy=source")).json() as CostSummary<SourceCost>;
    expect(sources.items).toEqual([expect.objectContaining({ source: "measured", review: 0.5, totalUsd: 0.5 })]);
    const day = localDate(T0);
    const days = await (await h.request("GET", `/api/v1/costs?from=${day}&to=${day}&groupBy=day`)).json() as CostSummary<{ day: string; totalUsd: number }>;
    expect(days.items).toEqual([expect.objectContaining({ day, totalUsd: 0.5 })]);
  });
});
