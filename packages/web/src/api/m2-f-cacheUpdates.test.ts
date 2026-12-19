// SPDX-License-Identifier: GPL-3.0-or-later
// 块 F：里程碑 2 的事件怎么写进缓存——任务单详情的子列表、Dot 之间的消息、信息搜集、层级图、Dot 列表的工具集版本。
import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { Agent, DotHierarchy, DotMail, InfoTask, WorkOrderDetail } from "@opendots/contracts";
import { applyCacheOps, matchesListFilter, planCacheOps } from "./cacheUpdates.ts";
import { isUntrackedAgent } from "../lib/status.ts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { agent, dot, stored } from "../test/fixtures.ts";
import { dotMail, dotSession, hDot, hierarchy, infoTask, workOrder } from "../test/m2-f-fixtures.ts";

function client(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
}

function apply(qc: QueryClient, ...events: Parameters<typeof planCacheOps>[0][]) {
  for (const e of events) applyCacheOps(qc, planCacheOps(e));
}

function detail(over: Partial<WorkOrderDetail> = {}): WorkOrderDetail {
  return { ...workOrder(), agents: [], infoTasks: [], dotMails: [], ...over };
}

describe("planCacheOps：里程碑 2 的事件", () => {
  it("Agent 更新也写进它挂的任务单详情和层级图", () => {
    const a = agent({ workOrderId: "wo_1" });
    const ops = planCacheOps(stored({ type: "agent.updated", payload: a }));
    expect(ops).toContainEqual({ op: "child", key: qk.workOrder("wo_1"), field: "agents", idField: "id", entity: a });
    expect(ops).toContainEqual({ op: "hierarchy", change: { kind: "agent", entity: a } });
    const loose = planCacheOps(stored({ type: "agent.updated", payload: agent({ workOrderId: null }) }));
    expect(loose.some((o) => o.op === "child")).toBe(false);
  });

  it("新会话改 Dot 列表的工具集版本", () => {
    const s = dotSession({ dotId: "dot_1", toolsetVersion: 2 });
    expect(planCacheOps(stored({ type: "dot_session.started", payload: s }))).toEqual([
      { op: "list", name: "dotSessions", idField: "id", entity: s },
      { op: "listPatch", name: "dots", idField: "id", id: "dot_1", patch: { toolsetVersion: 2 } },
      { op: "hierarchy", change: { kind: "session", entity: s } },
    ]);
  });

  it("信息搜集任务更新时重新拉它的工具调用记录和存下的网页列表", () => {
    const t = infoTask({ workOrderId: "wo_1" });
    const ops = planCacheOps(stored({ type: "info_task.updated", payload: t }));
    expect(ops).toContainEqual({ op: "list", name: "infoTasks", idField: "id", entity: t });
    expect(ops).toContainEqual({ op: "entity", key: qk.infoTask("info_1"), entity: t, ifPresent: true });
    expect(ops).toContainEqual({ op: "child", key: qk.workOrder("wo_1"), field: "infoTasks", idField: "id", entity: t });
    expect(ops).toContainEqual({ op: "invalidate", key: qk.infoLog("info_1") });
    expect(ops).toContainEqual({ op: "invalidate", key: qk.infoPages("info_1") });
    // 网页列表的键和单个网页的键不重叠：重新拉列表不会把已经展开的网页正文也重新拉一遍
    expect(qk.infoPages("info_1")[0]).not.toBe(qk.infoPage("info_1", 1)[0]);
  });

  it("Dot 之间的消息进列表；挂了单的也进单的详情", () => {
    const m = dotMail({ workOrderId: "wo_1" });
    expect(planCacheOps(stored({ type: "dot_mail.updated", payload: m }))).toEqual([
      { op: "list", name: "dotMails", idField: "id", entity: m },
      { op: "child", key: qk.workOrder("wo_1"), field: "dotMails", idField: "id", entity: m },
    ]);
  });
});

describe("matchesListFilter：不是实体字段的筛选", () => {
  it("owner=none 只要没有 Dot 的 Agent", () => {
    expect(matchesListFilter("agents", agent({ dotId: null }), { owner: "none" })).toBe(true);
    expect(matchesListFilter("agents", agent({ dotId: "dot_1" }), { owner: "none" })).toBe(false);
  });

  const HANDED = "2026-11-15T09:00:00.000Z";

  it("untracked=1 只要交接过来（takenOverAt 有值）、没挂任务单的", () => {
    expect(matchesListFilter("agents", agent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED }), { untracked: "1" })).toBe(true);
    expect(matchesListFilter("agents", agent({ dotId: "dot_1", workOrderId: "wo_1", takenOverAt: HANDED }), { untracked: "1" })).toBe(false);
    expect(matchesListFilter("agents", agent({ dotId: null, workOrderId: null }), { untracked: "1" })).toBe(false);
    expect(matchesListFilter("agents", agent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED }), { untracked: "1", dotId: "dot_2" })).toBe(false);
    // Dot 自己没挂单就派的（takenOverAt 为空）不算：和 core 的 isUntrackedAgent、服务端 /agents?untracked=1 一致。
    expect(matchesListFilter("agents", agent({ dotId: "dot_1", workOrderId: null, takenOverAt: null, createdBy: "dot" }), { untracked: "1" })).toBe(false);
  });

  it("untracked=1 不含已归档的：和服务端 /agents?untracked=1 一样（server/src/http/reads.ts）", () => {
    expect(matchesListFilter("agents", agent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED, status: "archived" }), { untracked: "1" })).toBe(false);
    // 状态和 untracked 一起筛时也一样：已归档的不算"未挂任务单"。
    expect(matchesListFilter("agents", agent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED, status: "archived" }), { untracked: "1", status: "archived" })).toBe(false);
    for (const s of ["idle", "running", "stopping", "stopped", "queued"] as const) {
      expect(matchesListFilter("agents", agent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED, status: s }), { untracked: "1" }), s).toBe(true);
    }
    // 判断集中在 isUntrackedAgent：层级图修补、Dot 页右栏都用它。
    expect(isUntrackedAgent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED, status: "idle" })).toBe(true);
    expect(isUntrackedAgent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED, status: "archived" })).toBe(false);
    expect(isUntrackedAgent({ dotId: "dot_1", takenOverAt: HANDED, status: "idle" })).toBe(true);
    expect(isUntrackedAgent({ workOrderId: null, takenOverAt: HANDED, status: "idle" })).toBe(false);
  });

  it("isUntrackedAgent 和 core 同一个条件：要有 takenOverAt；缺 takenOverAt 的不完整快照按 null 算", () => {
    expect(isUntrackedAgent({ dotId: "dot_1", workOrderId: null, takenOverAt: null, status: "idle" })).toBe(false);
    expect(isUntrackedAgent({ dotId: "dot_1", workOrderId: null, status: "idle" })).toBe(false);
    expect(isUntrackedAgent({ dotId: "dot_1", status: "idle" })).toBe(false);
    // 不完整的快照走列表缓存的本地匹配时同样不算。
    expect(matchesListFilter("agents", { id: "ag_x", dotId: "dot_1", workOrderId: null, status: "idle" }, { untracked: "1" })).toBe(false);
  });

  it("归档的 Agent 从 untracked=1 的列表缓存里移出", () => {
    const qc = client();
    qc.setQueryData(qk.agents({ untracked: "1" }), { items: [agent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED })], nextCursor: null });
    apply(qc, stored({ type: "agent.updated", payload: agent({ dotId: "dot_1", workOrderId: null, takenOverAt: HANDED, status: "archived" }) }));
    expect(qc.getQueryData<ListPage<Agent>>(qk.agents({ untracked: "1" }))!.items).toEqual([]);
  });

  it("Dot 消息按 dotId 筛时发件方、收件方都算", () => {
    const m = dotMail({ fromDotId: "dot_1", toDotId: "dot_2" });
    expect(matchesListFilter("dotMails", m, { dotId: "dot_1" })).toBe(true);
    expect(matchesListFilter("dotMails", m, { dotId: "dot_2" })).toBe(true);
    expect(matchesListFilter("dotMails", m, { dotId: "dot_3" })).toBe(false);
    expect(matchesListFilter("dotMails", m, { dotId: "dot_2", workOrderId: "wo_9" })).toBe(false);
  });

  it("别的列表照字段比", () => {
    expect(matchesListFilter("workOrders", workOrder({ dotId: "dot_1" }), { dotId: "dot_1" })).toBe(true);
    expect(matchesListFilter("workOrders", workOrder({ dotId: "dot_1" }), { dotId: "dot_2" })).toBe(false);
  });
});

describe("applyCacheOps：里程碑 2", () => {
  it("Agent 列表按 owner/untracked 放进或移出", () => {
    const qc = client();
    qc.setQueryData(qk.agents({ owner: "none" }), { items: [], nextCursor: null });
    qc.setQueryData(qk.agents({ untracked: "1" }), { items: [agent({ dotId: "dot_1", workOrderId: null })], nextCursor: null });
    // 你直接建的 Agent 被 Dot 接管、挂上任务单。
    apply(qc, stored({ type: "agent.updated", payload: agent({ dotId: null, workOrderId: null }) }));
    const get = (f: Parameters<typeof qk.agents>[0]) => qc.getQueryData<ListPage<Agent>>(qk.agents(f))!.items.map((a) => a.id);
    expect(get({ owner: "none" })).toEqual(["ag_1"]);
    expect(get({ untracked: "1" })).toEqual([]);
    apply(qc, stored({ type: "agent.updated", payload: agent({ dotId: "dot_1", workOrderId: "wo_1" }) }));
    expect(get({ owner: "none" })).toEqual([]);
  });

  it("任务单详情：自己的字段合并写入，子列表按编号替换或追加；没看过的不建缓存", () => {
    const qc = client();
    qc.setQueryData(qk.workOrder("wo_1"), detail({ agents: [agent({ id: "ag_1", workOrderId: "wo_1" })] }));
    apply(
      qc,
      stored({ type: "work_order.updated", payload: workOrder({ status: "input_required", inputRequired: "要哪个分支" }) }),
      stored({ type: "agent.updated", payload: agent({ id: "ag_1", workOrderId: "wo_1", status: "idle" }) }),
      stored({ type: "agent.updated", payload: agent({ id: "ag_2", workOrderId: "wo_1" }) }),
      stored({ type: "info_task.updated", payload: infoTask({ workOrderId: "wo_1" }) }),
      stored({ type: "dot_mail.updated", payload: dotMail({ workOrderId: "wo_1" }) }),
      stored({ type: "dot_mail.updated", payload: dotMail({ id: "dm_9", workOrderId: "wo_9" }) }),
    );
    const d = qc.getQueryData<WorkOrderDetail>(qk.workOrder("wo_1"))!;
    expect(d.status).toBe("input_required");
    expect(d.inputRequired).toBe("要哪个分支");
    expect(d.agents.map((a) => [a.id, a.status])).toEqual([
      ["ag_1", "idle"],
      ["ag_2", "running"],
    ]);
    expect(d.infoTasks.map((t: InfoTask) => t.id)).toEqual(["info_1"]);
    expect(d.dotMails.map((m: DotMail) => m.id)).toEqual(["dm_1"]);
    expect(qc.getQueryData(qk.workOrder("wo_9"))).toBeUndefined();
  });

  it("新会话改所有 Dot 列表里那个 Dot 的工具集版本", () => {
    const qc = client();
    qc.setQueryData(qk.dots(), { items: [{ ...dot(), toolsetVersion: 1 }, { ...dot({ id: "dot_2" }), toolsetVersion: 1 }], nextCursor: null });
    apply(qc, stored({ type: "dot_session.started", payload: dotSession({ dotId: "dot_1", toolsetVersion: 2 }) }));
    const items = qc.getQueryData<ListPage<{ id: string; toolsetVersion: number | null }>>(qk.dots())!.items;
    expect(items.map((d) => [d.id, d.toolsetVersion])).toEqual([
      ["dot_1", 2],
      ["dot_2", 1],
    ]);
  });

  it("Dot 消息列表按发件方或收件方筛", () => {
    const qc = client();
    qc.setQueryData(qk.dotMails({ dotId: "dot_2" }), { items: [], nextCursor: null });
    qc.setQueryData(qk.dotMails({ dotId: "dot_3" }), { items: [], nextCursor: null });
    apply(qc, stored({ type: "dot_mail.updated", payload: dotMail({ fromDotId: "dot_1", toDotId: "dot_2" }) }));
    expect(qc.getQueryData<ListPage<DotMail>>(qk.dotMails({ dotId: "dot_2" }))!.items).toHaveLength(1);
    expect(qc.getQueryData<ListPage<DotMail>>(qk.dotMails({ dotId: "dot_3" }))!.items).toHaveLength(0);
  });

  it("层级图就地修补；认不出时标记重新拉", () => {
    const qc = client();
    qc.setQueryData(qk.hierarchy(), hierarchy());
    apply(qc, stored({ type: "agent.updated", payload: agent({ dotId: "dot_1", workOrderId: null }) }));
    expect(qc.getQueryData<DotHierarchy>(qk.hierarchy())!.specialists[0]!.agents.map((a) => a.id)).toEqual(["ag_1"]);
    apply(qc, stored({ type: "agent.updated", payload: agent({ id: "ag_x", dotId: "dot_unknown" }) }));
    expect(qc.getQueryState(qk.hierarchy())!.isInvalidated).toBe(true);
  });

  it("归档会从当前列表移除 Dot，保留只读详情并刷新历史列表和层级图", () => {
    const qc = client();
    const d = dot({ id: "dot_1" });
    qc.setQueryData(qk.dots(), { items: [d, dot({ id: "dot_2" })], nextCursor: null });
    qc.setQueryData(qk.dot(d.id), d);
    qc.setQueryData(qk.archivedDots(), { items: [] });
    qc.setQueryData(qk.hierarchy(), hierarchy());
    const archivedAt = "2026-11-10T00:00:00.000Z";
    apply(qc, stored({ type: "dot.updated", payload: { ...d, archivedAt, status: "paused", currentSessionId: null } }));
    expect(qc.getQueryData(qk.dots())).toMatchObject({ items: [{ id: "dot_2" }] });
    expect(qc.getQueryData(qk.dot(d.id))).toMatchObject({ archivedAt });
    expect(qc.getQueryState(qk.archivedDots())!.isInvalidated).toBe(true);
    expect(qc.getQueryState(qk.hierarchy())!.isInvalidated).toBe(true);
  });

  it("没拉过层级图时不建它的缓存", () => {
    const qc = client();
    apply(qc, stored({ type: "dot.created", payload: dot({ id: "dot_9" }) }));
    expect(qc.getQueryData(qk.hierarchy())).toBeUndefined();
    qc.setQueryData(qk.hierarchy(), hierarchy({ specialists: [hDot()] }));
    apply(qc, stored({ type: "dot.created", payload: dot({ id: "dot_9", name: "后端 Dot" }) }));
    expect(qc.getQueryData<DotHierarchy>(qk.hierarchy())!.specialists.map((d) => d.name)).toEqual(["前端 Dot", "后端 Dot"]);
  });
});
