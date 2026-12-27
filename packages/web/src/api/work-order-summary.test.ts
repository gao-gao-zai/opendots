// SPDX-License-Identifier: GPL-3.0-or-later
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { expect, it } from "vitest";
import { applyCacheOps, planCacheOps } from "./cacheUpdates.ts";
import { goalWorkOrdersKey, workOrderSummaryKey } from "./workOrderSummary.ts";
import { useGoalWorkOrders, useWorkOrderSummary } from "./queries.ts";
import { qk } from "./keys.ts";
import { stored } from "../test/fixtures.ts";
import { workOrder } from "../test/m2-f-fixtures.ts";
import { ssr } from "../test/ssr.ts";

it("SSE invalidates scalar pages and goal snapshots without injecting another task body", () => {
  const qc = new QueryClient();
  const keys = [workOrderSummaryKey({ purpose: "inbox" }),
    workOrderSummaryKey({ purpose: "inbox", cursor: "second" }), goalWorkOrdersKey("chosen")];
  const page = { items: [], total: 0, nextCursor: null };
  for (const key of keys) qc.setQueryData(key, page);
  applyCacheOps(qc, planCacheOps(stored({
    type: "work_order.updated", payload: workOrder({ description: "UNRELATED BODY" }),
  })));
  for (const key of keys) {
    expect(qc.getQueryData(key)).toEqual(page);
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    expect(JSON.stringify(qc.getQueryData(key))).not.toContain("UNRELATED");
  }
  qc.clear();
});

it("summary filters and goals stay isolated and do not fall back to a full-body cache", () => {
  const query = { purpose: "composer" as const, owner: "dot_1", limit: 40 };
  const render = ssr(qc => {
    qc.setQueryData(qk.workOrders(), { items: [workOrder({ title: "FULL CACHE" })], nextCursor: null });
    qc.setQueryData(workOrderSummaryKey(query), {
      items: [{ id: "one", title: "SUMMARY" }], total: 90, nextCursor: "next",
    });
    qc.setQueryData(goalWorkOrdersKey("chosen"), {
      items: [workOrder({ title: "CHOSEN GOAL" })], nextCursor: null,
    });
  });
  function Probe() {
    const list = useWorkOrderSummary(query);
    const goal = useGoalWorkOrders("chosen");
    return (list.data?.items[0]?.title ?? "") + " · " + goal.data?.items[0]?.title;
  }
  const text = render(createElement(Probe));
  expect(text).toContain("SUMMARY");
  expect(text).toContain("CHOSEN GOAL");
  expect(text).not.toContain("FULL CACHE");
  expect(workOrderSummaryKey({ ...query, cursor: "next" })).not.toEqual(workOrderSummaryKey(query));
  expect(goalWorkOrdersKey("other")).not.toEqual(goalWorkOrdersKey("chosen"));
});
