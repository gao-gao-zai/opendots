// SPDX-License-Identifier: GPL-3.0-or-later
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { expect, it } from "vitest";
import { applyCacheOps, planCacheOps } from "./cacheUpdates.ts";
import { workOrderBoardKey, type WorkOrderBoardPage, type WorkOrderBoardQuery } from "./workOrderBoard.ts";
import { qk } from "./keys.ts";
import { useWorkOrderBoard } from "./queries.ts";
import { workOrder } from "../test/m2-f-fixtures.ts";
import { stored } from "../test/fixtures.ts";
import { ssr } from "../test/ssr.ts";

const query: WorkOrderBoardQuery = { tab: "all", closed: "7d", q: "", limit: 40 };
const page: WorkOrderBoardPage = { items: [{ id: "wo_1", title: "列表标题", dotId: "dot_1", status: "working", createdAt: "", updatedAt: "",
  origin: "user", issuerDotId: null, deadline: null, closedAt: null, stall: { count: 0, level: 0 }, managed: null,
  progress: { done: 1, total: 2, kind: "plan" } }], nextCursor: "next", total: 90,
  counts: { all: 90, submitted: 0, working: 90, input_required: 0, done: 0 }, asOf: "" };

it("SSE 只使看板失效，不能注入完整正文、突破页大小或伪造聚合计数", () => {
  const qc = new QueryClient();
  const key = workOrderBoardKey(query);
  const second = workOrderBoardKey({ ...query, cursor: "next" });
  qc.setQueryData(key, page); qc.setQueryData(second, page);
  qc.setQueryData(qk.workOrders(), { items: [], nextCursor: null });
  qc.setQueryData(qk.workOrderIndex(), { items: [], nextCursor: null });
  applyCacheOps(qc, planCacheOps(stored({ type: "work_order.updated", payload: workOrder({ description: "SECRET FULL BODY", title: "新标题" }) })));
  expect(qc.getQueryData(key)).toEqual(page); expect(qc.getQueryData(second)).toEqual(page);
  expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(second)?.isInvalidated).toBe(true);
  expect(JSON.stringify(qc.getQueryData(key))).not.toContain("SECRET");
  expect(qc.getQueryData(qk.workOrders())).toMatchObject({ items: [{ description: "SECRET FULL BODY" }] });
  expect(qc.getQueryData(qk.workOrderIndex())).toMatchObject({ items: [{ id: "wo_1", title: "新标题" }] });
  qc.clear();
});
it("页、搜索和栏目使用独立缓存，不从完整列表回退或自动加载余页", () => {
  expect(workOrderBoardKey({ ...query, cursor: "next" })).not.toEqual(workOrderBoardKey(query));
  expect(workOrderBoardKey({ ...query, q: "目标" })).not.toEqual(workOrderBoardKey(query));
  const render = ssr(qc => {
    qc.setQueryData(qk.workOrders(), { items: [workOrder({ title: "完整正文标题" })], nextCursor: null });
    qc.setQueryData(workOrderBoardKey(query), page);
  });
  function BoardTitle() { return useWorkOrderBoard(query).data?.items[0]?.title ?? "等待摘要"; }
  expect(render(createElement(BoardTitle))).toContain("列表标题");
  expect(render(createElement(BoardTitle))).not.toContain("完整正文标题");
});
