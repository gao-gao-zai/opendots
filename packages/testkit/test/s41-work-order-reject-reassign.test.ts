// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 41（m2-spec 9.2；2.4，D-59）：专业 Dot 拒绝任务单：不写理由被拒；写了理由后总 Dot 收到。
// 总 Dot 开新单、引用原单，改派给另一个专业 Dot；原单没结束时引用被拒；引用链超过 3 层被拒；结束了的单不能再改。
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario } from "../src/index.ts";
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

/** 办理的专业 Dot 拒绝一张单（写了理由），返回工具结果。 */
function reject(sc: Scenario, dotId: string, workOrderId: string, rejectReason: string) {
  return sc.dotTool("work_order_update", { workOrderId, status: "rejected", rejectReason }, { dotId });
}

describe("场景 41：拒绝、改派、引用原单的规则", () => {
  it("场景 41：不写理由的拒绝被拒；写了理由后单转 rejected，总 Dot 收到 source=dot 的拒绝理由", async () => {
    const { sc, chief, be } = await setup();
    const wo = await sc.issueWorkOrder({ title: "修登录按钮", description: "登录按钮点了没反应", toDotId: be });
    expect(wo.status).toBe("submitted");
    const chiefDeliveries = sc.find("deliveries", { dotId: chief }).length;

    // 不写理由：被拒，单还是 submitted，总 Dot 什么都没收到。
    const noReason = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: wo.workOrderId, status: "rejected" }, { dotId: be });
    expect(noReason.text).toContain("拒绝任务单时请写明理由");
    expect(lastRejection(sc, "work_order.update")).toEqual({ code: "bad_request", message: "拒绝任务单时请写明理由（rejectReason）" });
    // 理由只写空白也一样。
    const blank = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: wo.workOrderId, status: "rejected", rejectReason: "   " }, { dotId: be });
    expect(blank.text).toContain("拒绝任务单时请写明理由");
    expect(sc.get("workOrders", wo.workOrderId)).toMatchObject({ status: "submitted", rejectReason: null });
    expect(sc.find("deliveries", { dotId: chief })).toHaveLength(chiefDeliveries);

    // 写了理由：单转 rejected，记下理由；总 Dot 收到 work_order_update（source=dot），被唤醒、看到理由。
    const chiefRequests = sc.model.for(chief).requests.length;
    const ok = await reject(sc, be, wo.workOrderId, "按钮在前端页面里，不归后端管");
    expect(ok).toMatchObject({ workOrderId: wo.workOrderId, status: "rejected" });
    await sc.settle();
    const rejected = sc.get("workOrders", wo.workOrderId);
    expect(rejected).toMatchObject({ status: "rejected", rejectReason: "按钮在前端页面里，不归后端管" });
    expect(rejected.closedAt).not.toBeNull();
    const update = sc.one("deliveries", { dotId: chief, kind: "work_order_update" });
    expect(update).toMatchObject({ source: "dot", status: "delivered", attrs: { work_order: wo.workOrderId, from_dot: be, status: "rejected" } });
    expect(update.text).toContain("按钮在前端页面里，不归后端管");
    expect(sc.model.for(chief).requests.length).toBeGreaterThan(chiefRequests);
    const batch = batchesWith(sc, chief, "work_order_update", { work_order: wo.workOrderId }).at(-1)!;
    const item = itemOf(batch, "work_order_update")!;
    expect(item).toMatchObject({ source: "dot", attrs: { work_order: wo.workOrderId, from_dot: be, status: "rejected" } });
    expect(item.text).toContain("理由：\n按钮在前端页面里，不归后端管");
  });

  it("场景 41：总 Dot 开新单引用原单、改派给另一个专业 Dot；原单没结束时引用被拒；引用链超过 3 层被拒", async () => {
    const { sc, be, fe } = await setup();
    const wo1 = await sc.issueWorkOrder({ title: "修登录按钮", description: "登录按钮点了没反应", toDotId: be });
    await reject(sc, be, wo1.workOrderId, "按钮在前端页面里，不归后端管");

    // 改派：新单引用原单，交给另一个专业 Dot。
    const wo2 = await sc.issueWorkOrder({ title: "修登录按钮（改派）", description: "后端说是前端的问题", toDotId: fe, basedOnWorkOrderId: wo1.workOrderId });
    expect(wo2).toMatchObject({ status: "submitted" });
    expect(wo2.workOrderId).not.toBe(wo1.workOrderId);
    expect(sc.get("workOrders", wo2.workOrderId)).toMatchObject({ dotId: fe, basedOnWorkOrderId: wo1.workOrderId, origin: "dot", status: "submitted" });
    // 原单不变：还是 rejected、还是后端的。
    expect(sc.get("workOrders", wo1.workOrderId)).toMatchObject({ dotId: be, status: "rejected" });
    // 接手的专业 Dot 收到的 work_order 投递带 based_on，末尾有平台写的那句"原单可以用 work_order_read 查看"。
    const toFe = sc.one("deliveries", { dotId: fe, kind: "work_order" });
    expect(toFe).toMatchObject({ source: "dot", status: "delivered", attrs: { work_order: wo2.workOrderId, based_on: wo1.workOrderId } });
    const feItem = itemOf(batchesWith(sc, fe, "work_order", { work_order: wo2.workOrderId }).at(-1)!, "work_order")!;
    expect(feItem.attrs.based_on).toBe(wo1.workOrderId);
    expect(feItem.text).toContain(`原单 ${wo1.workOrderId}，原单可以用 work_order_read 查看`);
    // 原来的专业 Dot 没收到改派的单。
    expect(sc.find("deliveries", { dotId: be, kind: "work_order" }).map((d) => d.attrs.work_order)).toEqual([wo1.workOrderId]);

    // 原单没结束（wo2 还在 submitted）时引用它：被拒，不建单。
    const orders = sc.find("workOrders").length;
    const early = await sc.issueWorkOrder({ title: "返工", toDotId: be, basedOnWorkOrderId: wo2.workOrderId });
    expect(early.workOrderId).toBeUndefined();
    expect(early.text).toContain(`原单 ${wo2.workOrderId} 还没结束`);
    expect(lastRejection(sc, "work_order.create")?.code).toBe("invalid_state");
    expect(sc.find("workOrders")).toHaveLength(orders);
    // 接手的专业 Dot 接受了（working）也一样没结束：引用照样被拒。
    await sc.dotTool("work_order_update", { workOrderId: wo2.workOrderId, status: "working" }, { dotId: fe });
    const whileWorking = await sc.issueWorkOrder({ title: "返工", toDotId: be, basedOnWorkOrderId: wo2.workOrderId });
    expect(whileWorking.workOrderId).toBeUndefined();
    expect(whileWorking.text).toContain(`原单 ${wo2.workOrderId} 还没结束`);
    expect(lastRejection(sc, "work_order.create")?.code).toBe("invalid_state");
    expect(sc.find("workOrders")).toHaveLength(orders);

    // 接受之后也能拒绝（2.4：submitted、working、input_required 都能转 rejected），总 Dot 同样收到理由。
    const chief = sc.chiefDotId;
    await reject(sc, fe, wo2.workOrderId, "前端也查过了，是浏览器插件的问题");
    expect(sc.get("workOrders", wo2.workOrderId)).toMatchObject({ status: "rejected", rejectReason: "前端也查过了，是浏览器插件的问题" });
    const wo2Updates = sc.find("deliveries", { dotId: chief, kind: "work_order_update" }).filter((d) => d.attrs.work_order === wo2.workOrderId);
    expect(wo2Updates.map((d) => ({ source: d.source, status: d.attrs.status, from: d.attrs.from_dot }))).toEqual([{ source: "dot", status: "rejected", from: fe }]);
    expect(wo2Updates[0]!.text).toContain("理由：\n前端也查过了，是浏览器插件的问题");

    // 引用链：wo1（0 层）← wo2（1）← wo3（2）← wo4（3），都结束后再引用 wo4 就是第 4 层，被拒。
    const wo3 = await sc.issueWorkOrder({ title: "返工 2", toDotId: be, basedOnWorkOrderId: wo2.workOrderId });
    expect(wo3.status).toBe("submitted");
    await reject(sc, be, wo3.workOrderId, "还是不归后端");
    const wo4 = await sc.issueWorkOrder({ title: "返工 3", toDotId: fe, basedOnWorkOrderId: wo3.workOrderId });
    expect(wo4.status).toBe("submitted");
    await reject(sc, fe, wo4.workOrderId, "不归前端");
    const tooDeep = await sc.issueWorkOrder({ title: "返工 4", toDotId: be, basedOnWorkOrderId: wo4.workOrderId });
    expect(tooDeep.workOrderId).toBeUndefined();
    expect(tooDeep.text).toContain("引用链超过 3 层");
    expect(tooDeep.text).toContain("ask_user");
    expect(lastRejection(sc, "work_order.create")?.code).toBe("limit_exceeded");
    expect(sc.find("workOrders").map((w) => w.title)).not.toContain("返工 4");
    expect(sc.get("workOrders", wo4.workOrderId).basedOnWorkOrderId).toBe(wo3.workOrderId);
  });

  it("场景 41：结束了的单不能再改：办理方改状态、改进度都被拒，总 Dot 也取消不了", async () => {
    const { sc, chief, be } = await setup();
    const wo = await sc.issueWorkOrder({ title: "修登录按钮", description: "登录按钮点了没反应", toDotId: be });
    await reject(sc, be, wo.workOrderId, "不归后端管");
    const snapshot = sc.get("workOrders", wo.workOrderId);
    // 你让总 Dot 调工具时发的消息也是投递（source=user），只数别的来源。
    const fromOthers = () => sc.find("deliveries", { dotId: chief }).filter((d) => d.source !== "user");
    const chiefDeliveries = fromOthers().length;

    const reopen = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: wo.workOrderId, status: "working" }, { dotId: be });
    expect(reopen.text).toContain("任务单已经结束");
    expect(lastRejection(sc, "work_order.update")).toEqual({ code: "invalid_state", message: "任务单已经结束" });
    const progress = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: wo.workOrderId, progress: "其实还能做" }, { dotId: be });
    expect(progress.text).toContain("任务单已经结束");
    const result = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: wo.workOrderId, status: "completed", result: "做完了" }, { dotId: be });
    expect(result.text).toContain("任务单已经结束");
    const again = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: wo.workOrderId, status: "rejected", rejectReason: "换个理由" }, { dotId: be });
    expect(again.text).toContain("任务单已经结束");
    const cancel = await sc.chiefTool<{ text?: string }>("work_order_cancel", { workOrderId: wo.workOrderId, reason: "不做了" });
    expect(cancel.text).toContain("任务单已经结束");
    expect(lastRejection(sc, "work_order.cancel")).toEqual({ code: "invalid_state", message: "任务单已经结束" });

    // 单上什么都没变，总 Dot 也没有再收到投递。
    expect(sc.get("workOrders", wo.workOrderId)).toEqual(snapshot);
    expect(fromOthers()).toHaveLength(chiefDeliveries);
  });

  it("场景 41：完成了的、被取消了的单同样不能再改；已经完成的单取消不了，结果照样保留", async () => {
    const { sc, chief, be } = await setup();
    // 一张接受后交回结果（completed），一张被总 Dot 取消（canceled）。
    const done = await sc.issueWorkOrder({ title: "写接口文档", toDotId: be });
    await sc.dotTool("work_order_update", { workOrderId: done.workOrderId, status: "working" }, { dotId: be });
    await sc.dotTool("work_order_update", { workOrderId: done.workOrderId, status: "completed", result: "文档写好了" }, { dotId: be });
    const dropped = await sc.issueWorkOrder({ title: "改日志格式", toDotId: be });
    expect(await sc.chiefTool("work_order_cancel", { workOrderId: dropped.workOrderId, reason: "不用改了" })).toEqual({
      workOrderId: dropped.workOrderId,
      status: "canceled",
    });
    const before = { done: sc.get("workOrders", done.workOrderId), dropped: sc.get("workOrders", dropped.workOrderId) };
    expect(before.done).toMatchObject({ status: "completed", result: "文档写好了" });
    expect(before.dropped).toMatchObject({ status: "canceled", canceledBy: "dot" });
    const fromOthers = () => sc.find("deliveries", { dotId: chief }).filter((d) => d.source !== "user");
    const chiefDeliveries = fromOthers().length;
    const toBe = () => sc.find("deliveries", { dotId: be }).filter((d) => d.source !== "user").length;
    const beDeliveries = toBe();

    for (const id of [done.workOrderId, dropped.workOrderId]) {
      const attempts: Record<string, string>[] = [{ status: "working" }, { progress: "再改改" }, { status: "failed", result: "其实没做完" }, { status: "rejected", rejectReason: "不想做了" }];
      for (const args of attempts) {
        const r = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: id, ...args }, { dotId: be });
        expect(r.text).toContain("任务单已经结束");
        expect(lastRejection(sc, "work_order.update")).toEqual({ code: "invalid_state", message: "任务单已经结束" });
      }
      const cancel = await sc.chiefTool<{ text?: string }>("work_order_cancel", { workOrderId: id, reason: "再取消一次" });
      expect(cancel.text).toContain("任务单已经结束");
      expect(lastRejection(sc, "work_order.cancel")).toEqual({ code: "invalid_state", message: "任务单已经结束" });
    }
    // 你取消已经完成的单：同样被拒，结果照样保留（D-59 第 2 点）。
    const byUser = await sc.try("user", { type: "work_order.cancel", payload: { workOrderId: done.workOrderId, reason: "不要了" } });
    expect(byUser).toMatchObject({ status: "rejected", code: "invalid_state" });
    await sc.settle();

    expect(sc.get("workOrders", done.workOrderId)).toEqual(before.done);
    expect(sc.get("workOrders", dropped.workOrderId)).toEqual(before.dropped);
    expect(fromOthers()).toHaveLength(chiefDeliveries);
    expect(toBe()).toBe(beDeliveries);
  });
});
