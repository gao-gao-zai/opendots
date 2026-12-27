// SPDX-License-Identifier: GPL-3.0-or-later
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { applyCacheOps, planCacheOps } from "./cacheUpdates.ts";
import { qk } from "./keys.ts";
import { workOrderBoardKey, type WorkOrderBoardPage } from "./workOrderBoard.ts";
import { cachedReferences, workOrderReferencesKey } from "./workOrderReferences.ts";
import { ssr, emptyPage } from "../test/ssr.ts";
import { agent, stored } from "../test/fixtures.ts";
import { workOrder } from "../test/m2-f-fixtures.ts";
import { WorkOrdersPage } from "../pages/work-orders/WorkOrdersPage.tsx";
import { DotSidePanel } from "../pages/dots/DotSidePanel.tsx";
import { ChiefSidePanel } from "../pages/dots/ChiefSidePanel.tsx";
import { AgentsPage } from "../pages/agents/AgentsPage.tsx";

const row = { id: "wo_a", number: 101, title: "有界摘要", dotId: "dot_a", status: "working" as const, createdAt: "2026-11-15T00:00:00.000Z", updatedAt: "2026-11-15T00:00:00.000Z",
  origin: "user", issuerDotId: null, deadline: null, closedAt: null, stall: { count: 0, level: 0 }, managed: null, progress: { done: 0, total: 0, kind: "plan" as const } };
const page: WorkOrderBoardPage = { items: [row], nextCursor: "next", total: 1000, counts: { all: 1000, submitted: 0, working: 1000, input_required: 0, done: 0 }, openByDot: { dot_a: 1000 }, asOf: "2026-11-15T00:00:00.000Z" };

describe("C40 有界页面和事件隔离", () => {
  it("主控首屏直接显示服务端编号，不挂全局 index 或完整任务单列表", () => {
    let client!: QueryClient;
    const render = ssr(qc => { client = qc; qc.setQueryData(workOrderBoardKey({ tab: "all", closed: "7d", q: "", limit: 40 }), page); });
    const html = render(createElement(WorkOrdersPage, { route: { page: "workOrders", workOrderId: null, filter: {} } }));
    expect(html).toContain("#101"); expect(html).toContain("有界摘要");
    const keys = client.getQueryCache().getAll().map(query => query.queryKey);
    expect(keys.some(key => key[0] === "workOrders" && key.length === 2)).toBe(false);
    expect(client.getQueryState(qk.workOrderIndex())).toBeUndefined();
  });

  it("总/专业 Dot 侧栏只挂40项摘要页，保留聚合数量和翻页入口", () => {
    for (const chief of [false, true]) {
      let client!: QueryClient;
      const filter = chief ? { issuerDotId: "dot_a" } : { dotId: "dot_a" };
      const render = ssr(qc => {
        client = qc;
        qc.setQueryData(workOrderBoardKey({ ...filter, tab: "all", closed: chief ? "7d" : "all", q: "", limit: 40, sort: chief ? "board" : "activity" }), page);
        qc.setQueryData(qk.agents({ dotId: "dot_a" }), emptyPage);
        qc.setQueryData(qk.dotMails({ dotId: "dot_a" }), emptyPage);
        qc.setQueryData(qk.infoTasks({ dotId: "dot_a" }), emptyPage);
        qc.setQueryData(qk.merges(), emptyPage);
      });
      const html = render(chief ? createElement(ChiefSidePanel, { dotId: "dot_a" }) : createElement(DotSidePanel, { dotId: "dot_a" }));
      expect(html).toContain("#101"); expect(html).toContain("1000"); expect(html).toContain("下一页");
      const workQueries = client.getQueryCache().getAll().filter(query => query.queryKey[0] === "workOrders");
      expect(workQueries.every(query => query.queryKey[2] === "board")).toBe(true);
    }
  });

  it("Agent 只为当前40个可见项查任务引用，不挂全局索引或完整单", () => {
    let client!: QueryClient;
    const agents = Array.from({ length: 41 }, (_, index) => agent({ id: "agent_" + String(index).padStart(3, "0"), title: "Agent " + index,
      workOrderId: index === 40 ? "wo_hidden" : "wo_a" }));
    const render = ssr(qc => {
      client = qc; qc.setQueryData(qk.agents({}), { items: agents, nextCursor: null });
      qc.setQueryData(workOrderReferencesKey(["wo_a"]), { items: [{ id: "wo_a", title: "有界摘要", number: 101 }] });
    });
    const html = render(createElement(AgentsPage, { route: { page: "agents", agentId: null, filter: {} } }));
    expect(html).toContain("#101"); expect(html).toContain("共 41 个"); expect(html).not.toContain("Agent 40<");
    expect(client.getQueryState(qk.workOrderIndex())).toBeUndefined();
    expect(client.getQueryCache().getAll().filter(query => query.queryKey[2] === "references")
      .every(query => JSON.stringify(query.queryKey).includes("wo_hidden") === false)).toBe(true);
  });

  it("任务事件只使引用缓存失效，不注入正文、不跨ID补齐，编号沿用创建顺序", () => {
    const qc = new QueryClient();
    const first = workOrderReferencesKey(["wo_a"]);
    const second = workOrderReferencesKey(["wo_b"]);
    const original = { items: [{ id: "wo_a", title: "原标题", number: 1 }] };
    qc.setQueryData(first, original); qc.setQueryData(second, { items: [] });
    applyCacheOps(qc, planCacheOps(stored({ type: "work_order.updated", payload: workOrder({ id: "wo_a", title: "新标题", description: "PRIVATE BODY" }) })));
    expect(qc.getQueryData(first)).toEqual(original); expect(qc.getQueryData(second)).toEqual({ items: [] });
    expect(qc.getQueryState(first)?.isInvalidated).toBe(true); expect(qc.getQueryState(second)?.isInvalidated).toBe(true);
    expect(JSON.stringify(qc.getQueryData(first))).not.toContain("PRIVATE");
    expect(cachedReferences([workOrder({ id: "wo_b" }), workOrder({ id: "wo_a" })], ["wo_b"]).items).toMatchObject([{ id: "wo_b", number: 2 }]);
    qc.clear();
  });
});
