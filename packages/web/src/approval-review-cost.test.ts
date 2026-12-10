// SPDX-License-Identifier: GPL-3.0-or-later
import type { StoredEvent } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { planCacheOps } from "./api/cacheUpdates.ts";
import { qk } from "./api/keys.ts";
import { partsText } from "./pages/dots/spend.ts";
import { woCostPartsText } from "./pages/work-orders/budget.ts";
import { request } from "./test/fixtures.ts";

describe("自动审核费用显示与缓存", () => {
  it("Dot 和任务单按独立分项显示，旧服务端的分项仍可显示", () => {
    expect(partsText({ self: 1, info: 2, agents: 3, review: 0.25 })).toContain("自动审核 $0.25");
    expect(partsText({ self: 1, info: 2, agents: 3 })).not.toContain("自动审核");
    expect(woCostPartsText({ totalUsd: 1.25, agentsUsd: 1, infoUsd: 0, reviewUsd: 0.25 })).toContain("自动审核 $0.25");
    expect(woCostPartsText({ totalUsd: 1, agentsUsd: 1, infoUsd: 0 })).not.toContain("自动审核");
  });

  it("审核费用更新使平台、Dot 和快照任务单的费用重新读取", () => {
    const payload = request({ autoReview: {
      status: "manual", model: { provider: "test", modelId: "review", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null },
      policyHash: "p", requestHash: "r", requestedAt: "2026-12-08T00:00:00.000Z", startedAt: "2026-12-08T00:00:00.000Z", completedAt: "2026-12-08T00:00:01.000Z",
      workOrderId: "wo_snapshot", reason: "test", usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: 0.25 },
    } });
    const ops = planCacheOps({ body: { type: "request.updated", payload } } as StoredEvent);
    expect(ops).toContainEqual({ op: "invalidate", key: qk.dotCosts() });
    expect(ops).toContainEqual({ op: "invalidate", key: qk.costs() });
    expect(ops).toContainEqual({ op: "invalidate", key: qk.workOrder("wo_snapshot") });
    expect(planCacheOps({ body: { type: "request.updated", payload: request() } } as StoredEvent)).toHaveLength(1);
  });
});
