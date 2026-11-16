// SPDX-License-Identifier: GPL-3.0-or-later
// 块 F：层级图的就地修补和分组（lib/hierarchy.ts）。
import { describe, expect, it } from "vitest";
import { groupAgentsByWorkOrder, issuedCountByDot, patchHierarchy } from "./hierarchy.ts";
import { agent, dot } from "../test/fixtures.ts";
import { dotSession, hDot, hierarchy, workOrder } from "../test/m2-f-fixtures.ts";

const hAgent = (id: string, workOrderId: string | null, untracked = false) => ({ id, title: "读代码", status: "running" as const, workOrderId, untracked });

describe("patchHierarchy", () => {
  it("Agent 从原来的位置挪到现在该在的地方；归档的拿掉", () => {
    const h = hierarchy({ unownedAgents: [hAgent("ag_1", null)] });
    // 你直接建的 Agent 交给了前端 Dot。
    const moved = patchHierarchy(h, { kind: "agent", entity: agent({ dotId: "dot_1", workOrderId: "wo_1" }) })!;
    expect(moved.unownedAgents).toEqual([]);
    expect(moved.specialists[0]!.agents).toEqual([{ id: "ag_1", title: "读代码", status: "running", workOrderId: "wo_1", untracked: false }]);
    const untracked = patchHierarchy(moved, { kind: "agent", entity: agent({ dotId: "dot_1", workOrderId: null, takenOverAt: "2026-11-15T09:00:00.000Z" }) })!;
    expect(untracked.specialists[0]!.agents[0]!.untracked).toBe(true);
    // Dot 自己没挂单就派的（takenOverAt 为空）不算"未挂任务单"：和 core 的 isUntrackedAgent、服务端层级图一致。
    const own = patchHierarchy(moved, { kind: "agent", entity: agent({ dotId: "dot_1", workOrderId: null, takenOverAt: null, createdBy: "dot" }) })!;
    expect(own.specialists[0]!.agents[0]!.untracked).toBe(false);
    const archived = patchHierarchy(moved, { kind: "agent", entity: agent({ dotId: "dot_1", status: "archived" }) })!;
    expect(archived.specialists[0]!.agents).toEqual([]);
  });

  it("Agent 归到图里没有的 Dot：返回 null，让它重新拉", () => {
    expect(patchHierarchy(hierarchy(), { kind: "agent", entity: agent({ dotId: "dot_x" }) })).toBeNull();
  });

  it("新的专业 Dot 追加；已有的只改名字和状态；第二个总 Dot 认不出", () => {
    const h = hierarchy();
    const added = patchHierarchy(h, { kind: "dot", entity: dot({ id: "dot_2", name: "后端 Dot" }) })!;
    expect(added.specialists.map((d) => d.id)).toEqual(["dot_1", "dot_2"]);
    expect(added.specialists[1]!.toolsetVersion).toBeNull();
    const renamed = patchHierarchy(h, { kind: "dot", entity: dot({ name: "网页 Dot", status: "paused" }) })!;
    expect(renamed.specialists[0]).toMatchObject({ name: "网页 Dot", status: "paused", toolsetVersion: 2 });
    expect(patchHierarchy(h, { kind: "dot", entity: dot({ id: "dot_c2", role: "chief" }) })).toBeNull();
    const noChief = patchHierarchy(hierarchy({ chief: null }), { kind: "dot", entity: dot({ id: "dot_c", role: "chief", name: "总 Dot" }) })!;
    expect(noChief.chief?.id).toBe("dot_c");
  });

  it("新开的会话改工具集版本；结束的会话、不认识的 Dot 不动", () => {
    const h = hierarchy({ specialists: [hDot({ toolsetVersion: 1 })] });
    expect(patchHierarchy(h, { kind: "session", entity: dotSession({ toolsetVersion: 2 }) })!.specialists[0]!.toolsetVersion).toBe(2);
    expect(patchHierarchy(h, { kind: "session", entity: dotSession({ status: "ended" }) })).toBe(h);
    expect(patchHierarchy(h, { kind: "session", entity: dotSession({ dotId: "dot_x" }) })).toBe(h);
  });

  it("在办的任务单放进办理的 Dot 和下单的总 Dot；结束的拿掉", () => {
    const h = hierarchy();
    const wo = workOrder({ origin: "dot", issuerDotId: "dot_c", trigger: "other", acceptanceCriteria: "能登录" });
    const placed = patchHierarchy(h, { kind: "workOrder", entity: wo })!;
    expect(placed.specialists[0]!.workOrders.map((w) => w.id)).toEqual(["wo_1"]);
    expect(placed.chief!.workOrders.map((w) => w.id)).toEqual(["wo_1"]);
    const done = patchHierarchy(placed, { kind: "workOrder", entity: { ...wo, status: "completed" } })!;
    expect(done.specialists[0]!.workOrders).toEqual([]);
    expect(done.chief!.workOrders).toEqual([]);
    expect(patchHierarchy(h, { kind: "workOrder", entity: workOrder({ dotId: "dot_x" }) })).toBeNull();
  });
});

describe("层级图的显示", () => {
  it("专业 Dot 的 Agent 按任务单分组，挂在已结束单上的和没挂单的单列", () => {
    const d = hDot({
      workOrders: [{ id: "wo_1", title: "修登录页", status: "working", origin: "user", dotId: "dot_1", issuerDotId: null }],
      agents: [hAgent("ag_1", "wo_1"), hAgent("ag_2", "wo_old"), hAgent("ag_3", null, true)],
    });
    expect(groupAgentsByWorkOrder(d).map((g) => [g.workOrderId, g.title, g.agents.map((a) => a.id)])).toEqual([
      ["wo_1", "修登录页", ["ag_1"]],
      ["", "已结束的任务单", ["ag_2"]],
      [null, "未挂任务单", ["ag_3"]],
    ]);
    expect(groupAgentsByWorkOrder(hDot())).toEqual([]);
  });

  it("没挂单的只有 untracked 的列'未挂任务单'；其余没挂单的（Dot 没挂单派的、M1 留下的）另列'没有任务单'，不丢", () => {
    const d = hDot({ agents: [hAgent("ag_own", null, false), hAgent("ag_handed", null, true), hAgent("ag_m1", null, false)] });
    const groups = groupAgentsByWorkOrder(d);
    expect(groups.map((g) => [g.key, g.workOrderId, g.title, g.agents.map((a) => a.id)])).toEqual([
      ["untracked", null, "未挂任务单", ["ag_handed"]],
      ["none", null, "没有任务单", ["ag_own", "ag_m1"]],
    ]);
    // 只有 Dot 自己没挂单派的：不出现"未挂任务单"这一组。
    expect(groupAgentsByWorkOrder(hDot({ agents: [hAgent("ag_own", null, false)] })).map((g) => g.title)).toEqual(["没有任务单"]);
    // 每组的 key 不重复（层级图拿它当 React 的 key）。
    const all = groupAgentsByWorkOrder(hDot({
      workOrders: [{ id: "wo_1", title: "a", status: "working", origin: "user", dotId: "dot_1", issuerDotId: null }],
      agents: [hAgent("ag_1", "wo_1"), hAgent("ag_2", "wo_old"), hAgent("ag_3", null, true), hAgent("ag_4", null)],
    }));
    expect(new Set(all.map((g) => g.key)).size).toBe(all.length);
  });

  it("总 Dot 下发、在办的单按专业 Dot 计数", () => {
    const chief = hDot({
      id: "dot_c",
      role: "chief",
      workOrders: [
        { id: "wo_1", title: "a", status: "working", origin: "dot", dotId: "dot_1", issuerDotId: "dot_c" },
        { id: "wo_2", title: "b", status: "submitted", origin: "dot", dotId: "dot_1", issuerDotId: "dot_c" },
        { id: "wo_3", title: "c", status: "working", origin: "dot", dotId: "dot_2", issuerDotId: "dot_c" },
      ],
    });
    expect([...issuedCountByDot(chief)]).toEqual([
      ["dot_1", 2],
      ["dot_2", 1],
    ]);
    expect(issuedCountByDot(null).size).toBe(0);
  });
});
