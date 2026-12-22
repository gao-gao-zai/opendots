// SPDX-License-Identifier: GPL-3.0-or-later
import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { applyCacheOps, planCacheOps } from "./cacheUpdates.ts";
import { qk, type ListPage, type WorkOrderIndexEntry } from "./keys.ts";
import { stored } from "../test/fixtures.ts";
import { workOrder } from "../test/m2-f-fixtures.ts";
import { workOrderNumbers } from "../pages/work-orders/workOrders.ts";
import { indexWorkOrders } from "../pages/dots/drawer/workOrderIndex.ts";

it("shared index patches titles and appends orders without copying bodies or changing global numbers", () => {
  const qc = new QueryClient();
  const first = workOrder({ id: "wo_a", title: "same" });
  const second = workOrder({ id: "wo_b", title: "same", description: "large private body" });
  const entry = ({ id, title, createdAt }: WorkOrderIndexEntry) => ({ id, title, createdAt });
  qc.setQueryData(qk.workOrderIndex(), { items: [entry(first)], nextCursor: null });
  applyCacheOps(qc, planCacheOps(stored({ type: "work_order.updated", payload: second })));
  applyCacheOps(qc, planCacheOps(stored({ type: "work_order.updated", payload: { ...first, title: "renamed" } })));
  const page = qc.getQueryData<ListPage<WorkOrderIndexEntry>>(qk.workOrderIndex())!;
  expect(page.items).toEqual([entry({ ...first, title: "renamed" }), entry(second)]);
  expect(page.items.every(w => Object.keys(w).sort().join() === "createdAt,id,title")).toBe(true);
  expect(workOrderNumbers(page.items)).toEqual(workOrderNumbers([first, second]));
  const idx = indexWorkOrders(page.items);
  expect(idx.numberOf("wo_b")).toBe(2);
  expect(idx.byTitle.get("same")?.id).toBe("wo_b");
  expect(qc.getQueryData(qk.workOrders())).toBeUndefined();
  qc.clear();
});
