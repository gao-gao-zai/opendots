// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 42（m2-spec 9.2；2.4）：任务单的约束。相同 dedupeKey 返回原单，toDotId 不同时被拒；
// submitted 时 agent_spawn、plan_update、workspace_request、branch_merge、交回结果都被拒，info_search 可以；
// 专业 Dot 改不了别人的单；你交代的单不能拒绝；没写时区的截止时间被拒，带 +08:00 的存成 UTC。
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, git } from "../src/index.ts";
import { batchesWith, itemOf, lastRejection } from "./helpers/g1-workorders.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

async function setup(): Promise<{ sc: Scenario; chief: string; be: string; fe: string }> {
  s = await Scenario.create({ chief: true, dots: [{ name: "后端", charter: "管后端" }, { name: "前端", charter: "管前端" }] });
  return { sc: s, chief: s.chiefDotId, be: s.dots["后端"]!, fe: s.dots["前端"]! };
}

const ACCEPT_FIRST = "先用 work_order_update 接受任务单";

describe("场景 42：任务单的约束", () => {
  it("场景 42：相同 dedupeKey 返回原单，不再投递；办理方不同时被拒", async () => {
    const { sc, chief, be, fe } = await setup();
    const first = await sc.issueWorkOrder({ title: "加登录", toDotId: be, dedupeKey: "login" });
    expect(first).toMatchObject({ status: "submitted" });
    expect(first.deduplicated).toBeUndefined();

    // 同一个总 Dot、同一个 dedupeKey、原单还没结束：返回原单，不建新单、不再投递。
    const again = await sc.issueWorkOrder({ title: "加登录（再说一遍）", toDotId: be, dedupeKey: "login" });
    expect(again).toEqual({ workOrderId: first.workOrderId, status: "submitted", deduplicated: true });
    expect(sc.find("workOrders", { issuerDotId: chief })).toHaveLength(1);
    expect(sc.get("workOrders", first.workOrderId).title).toBe("加登录");
    expect(sc.find("deliveries", { dotId: be, kind: "work_order" })).toHaveLength(1);

    // 同一个 dedupeKey 给另一个专业 Dot：被拒，提示换一个，不悄悄拿回别人的单。
    const other = await sc.issueWorkOrder({ title: "加登录", toDotId: fe, dedupeKey: "login" });
    expect(other.workOrderId).toBeUndefined();
    expect(other.text).toContain(`这个 dedupeKey 已经用在给「后端」（${be}）的单 ${first.workOrderId} 上，换一个`);
    expect(lastRejection(sc, "work_order.create")?.code).toBe("conflict");
    expect(sc.find("workOrders", { issuerDotId: chief })).toHaveLength(1);
    expect(sc.find("deliveries", { dotId: fe, kind: "work_order" })).toEqual([]);

    // 对照：原单结束（被拒）之后，同一个 dedupeKey 就不再指向它，给谁都是开一张新单。
    await sc.dotTool("work_order_update", { workOrderId: first.workOrderId, status: "rejected", rejectReason: "不归后端" }, { dotId: be });
    const fresh = await sc.issueWorkOrder({ title: "加登录", toDotId: fe, dedupeKey: "login" });
    expect(fresh).toMatchObject({ status: "submitted" });
    expect(fresh.deduplicated).toBeUndefined();
    expect(fresh.workOrderId).not.toBe(first.workOrderId);
    expect(sc.get("workOrders", fresh.workOrderId)).toMatchObject({ dotId: fe, dedupeKey: "login" });
    expect(sc.find("deliveries", { dotId: fe, kind: "work_order" })).toHaveLength(1);
  });

  it("场景 42：submitted 时派 Agent、改计划、申请工作区、合并、交回结果都被拒，info_search 可以；接受之后改计划就行", async () => {
    const { sc, be } = await setup();
    await sc.info.enable({ sources: [] });
    const wo = await sc.issueWorkOrder({ title: "加登录", toDotId: be });
    const woId = wo.workOrderId;
    const root = sc.one("workspaces", { kind: "project_root" });
    const workspaces = sc.find("workspaces").length;
    git(sc.repo, "branch", "feature");

    const spawn = await sc.dotTool<{ text?: string }>("agent_spawn", {
      title: "写登录页",
      brief: "写登录页",
      workspaceId: root.id,
      preset: "read_only",
      workOrderId: woId,
    });
    expect(spawn.text).toContain(ACCEPT_FIRST);
    expect(lastRejection(sc, "agent.spawn")).toEqual({ code: "invalid_state", message: ACCEPT_FIRST });
    expect(sc.find("agents")).toEqual([]);

    const plan = await sc.dotTool<{ text?: string }>("plan_update", { workOrderId: woId, steps: [{ title: "设计接口" }] });
    expect(plan.text).toContain(ACCEPT_FIRST);
    expect(lastRejection(sc, "plan.update")?.code).toBe("invalid_state");
    expect(sc.get("workOrders", woId).plan).toEqual([]);

    const ws = await sc.dotTool<{ text?: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "login", workOrderId: woId });
    expect(ws.text).toContain(ACCEPT_FIRST);
    expect(lastRejection(sc, "workspace.request")?.code).toBe("invalid_state");
    expect(sc.find("workspaces")).toHaveLength(workspaces);

    const merge = await sc.dotTool<{ text?: string }>("branch_merge", { projectId: sc.projectId, sourceBranch: "feature", workOrderId: woId });
    expect(merge.text).toContain(ACCEPT_FIRST);
    expect(lastRejection(sc, "branch.merge")?.code).toBe("invalid_state");
    expect(sc.find("merges")).toEqual([]);

    for (const status of ["completed", "partially_completed", "failed"] as const) {
      const r = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: woId, status, result: "做完了" });
      expect(r.text).toContain(ACCEPT_FIRST);
      expect(lastRejection(sc, "work_order.update")?.code).toBe("invalid_state");
    }
    // 没接受之前连只报进度也不行。
    const progress = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: woId, progress: "先看看" });
    expect(progress.text).toContain(ACCEPT_FIRST);
    expect(sc.get("workOrders", woId)).toMatchObject({ status: "submitted", result: null, progress: null });

    // info_search 不受限：决定接不接之前可以先查资料，任务挂在这张单上。
    const info = await sc.dotTool<{ infoTaskId: string; status: string }>("info_search", { mode: "web", question: "登录页一般要做哪些校验？", workOrderId: woId });
    expect(info.infoTaskId).toMatch(/^inf_/);
    await sc.settle();
    expect(sc.info.task(info.infoTaskId)).toMatchObject({ dotId: be, workOrderId: woId, mode: "web", status: "completed" });
    expect(sc.one("deliveries", { dotId: be, kind: "info_result" })).toMatchObject({ source: "agent", status: "delivered" });
    expect(sc.get("workOrders", woId).status).toBe("submitted");

    // 接受之后同样的计划就能写了（对照：上面被拒是因为还没接受）。
    await sc.dotTool("work_order_update", { workOrderId: woId, status: "working" });
    const planned = await sc.dotTool<{ steps: unknown[] }>("plan_update", { workOrderId: woId, steps: [{ title: "设计接口" }] });
    expect(planned.steps).toHaveLength(1);
  });

  it("场景 42：专业 Dot 改不了别人的单；你交代的单不能拒绝", async () => {
    const { sc, chief, be, fe } = await setup();
    const wo = await sc.issueWorkOrder({ title: "加登录", toDotId: be });

    // 前端去改后端的单：接受、拒绝、交结果、改计划都被拒（forbidden），单不变。
    const attempts: Record<string, string>[] = [{ status: "working" }, { status: "rejected", rejectReason: "我来拒" }, { status: "completed", result: "我做完了" }];
    for (const args of attempts) {
      const r = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: wo.workOrderId, ...args }, { dotId: fe });
      expect(r.text).toContain("这张任务单不属于你");
      expect(lastRejection(sc, "work_order.update")).toEqual({ code: "forbidden", message: "这张任务单不属于你" });
    }
    const plan = await sc.dotTool<{ text?: string }>("plan_update", { workOrderId: wo.workOrderId, steps: [{ title: "抢活" }] }, { dotId: fe });
    expect(plan.text).toContain("这张任务单不属于你");
    expect(sc.get("workOrders", wo.workOrderId)).toMatchObject({ dotId: be, status: "submitted", rejectReason: null, result: null, plan: [] });
    expect(sc.find("deliveries", { dotId: chief, kind: "work_order_update" })).toEqual([]);

    // 你交代、专业 Dot 自己登记的单（origin=user）也只能由办理方改：别的专业 Dot 改不了。
    const own = await sc.dotTool<{ workOrderId: string; status: string }>("work_order_open", { title: "整理接口文档", description: "你让后端整理的" }, { dotId: be });
    expect(own.status).toBe("working");
    const steal = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: own.workOrderId, status: "completed", result: "我替它做了" }, { dotId: fe });
    expect(steal.text).toContain("这张任务单不属于你");

    // 你交代的单不能拒绝（写了理由也不行），有不同意见直接跟你说。
    const r = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: own.workOrderId, status: "rejected", rejectReason: "不想做" }, { dotId: be });
    expect(r.text).toContain("用户交代的任务单不能拒绝");
    expect(lastRejection(sc, "work_order.update")?.code).toBe("bad_request");
    expect(sc.get("workOrders", own.workOrderId)).toMatchObject({ origin: "user", dotId: be, status: "working", rejectReason: null });
  });

  it("场景 42：截止时间没写时区被拒；带 +08:00 的存成 UTC", async () => {
    const { sc, chief, be } = await setup();
    const noTz = await sc.issueWorkOrder({ title: "加登录", toDotId: be, deadline: "2026-12-01T18:00:00" });
    expect(noTz.workOrderId).toBeUndefined();
    expect(noTz.text).toContain("没写时区");
    expect(lastRejection(sc, "work_order.create")?.code).toBe("bad_request");
    // 日期和时间之间用空格、没写时区，同样被拒。
    const noTz2 = await sc.issueWorkOrder({ title: "加登录", toDotId: be, deadline: "2026-12-01 18:00" });
    expect(noTz2.text).toContain("没写时区");
    expect(sc.find("workOrders", { issuerDotId: chief })).toEqual([]);
    expect(sc.find("deliveries", { dotId: be, kind: "work_order" })).toEqual([]);

    const ok = await sc.issueWorkOrder({ title: "加登录", toDotId: be, deadline: "2026-12-01T18:00:00+08:00" });
    expect(ok.status).toBe("submitted");
    const wo = sc.get("workOrders", ok.workOrderId);
    expect(wo.deadline).toBe("2026-12-01T10:00:00.000Z");
    expect(wo.deadline).toBe(new Date("2026-12-01T18:00:00+08:00").toISOString());
    // 投给专业 Dot 的也是 UTC。
    const d = sc.one("deliveries", { dotId: be, kind: "work_order" });
    expect(d.attrs.deadline).toBe("2026-12-01T10:00:00.000Z");
    const item = itemOf(batchesWith(sc, be, "work_order", { work_order: ok.workOrderId }).at(-1)!, "work_order")!;
    expect(item.attrs.deadline).toBe("2026-12-01T10:00:00.000Z");
    expect(item.text).toContain("截止时间：2026-12-01T10:00:00.000Z（UTC）");
  });
});
