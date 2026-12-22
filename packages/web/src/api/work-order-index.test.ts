// SPDX-License-Identifier: GPL-3.0-or-later
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { expect, it } from "vitest";
import { applyCacheOps, planCacheOps } from "./cacheUpdates.ts";
import { qk, type ListPage, type WorkOrderIndexEntry } from "./keys.ts";
import { useWorkOrderIndexRows } from "./queries.ts";
import { stored } from "../test/fixtures.ts";
import { ssr } from "../test/ssr.ts";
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

it("任务单命令在事件流中断时也会使已有编号索引失效", async () => {
  const qc = new QueryClient();
  qc.setQueryData(qk.workOrders(), { items: [], nextCursor: null });
  qc.setQueryData(qk.workOrderIndex(), { items: [], nextCursor: null });
  await qc.invalidateQueries({ queryKey: qk.workOrders() });
  expect(qc.getQueryState(qk.workOrderIndex())?.isInvalidated).toBe(true);
  const updated = workOrder({ description: "完整正文" });
  applyCacheOps(qc, planCacheOps(stored({ type: "work_order.updated", payload: updated })));
  expect(qc.getQueryState(qk.workOrderIndex())?.isInvalidated).toBe(true);
  expect(qc.getQueryState(qk.workOrders())?.isInvalidated).toBe(true);
  expect(qc.getQueryData(qk.workOrders())).toMatchObject({ items: [{ description: "完整正文" }] });
  expect(qc.getQueryData(qk.workOrderIndex())).toEqual({
    items: [{ id: updated.id, title: updated.title, createdAt: updated.createdAt }], nextCursor: null,
  });
  qc.clear();
});

it("不会从已经失效的完整列表初始化标题索引", () => {
  const render = ssr(qc => {
    qc.setQueryData(qk.workOrders(), { items: [workOrder({ title: "过期标题" })], nextCursor: null });
    void qc.invalidateQueries({ queryKey: ["workOrders"] });
  });
  function IndexTitle() {
    return useWorkOrderIndexRows().data?.items[0]?.title ?? "等待刷新";
  }
  expect(render(createElement(IndexTitle))).toBe("等待刷新");
});
