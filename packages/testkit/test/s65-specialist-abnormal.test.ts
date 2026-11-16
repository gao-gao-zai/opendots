// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 65（m2-spec 9.2）：专业 Dot 出异常。手上有总 Dot 的单时因失控保护暂停，总 Dot 被唤醒；你手动暂停时总 Dot 不被唤醒，
// 下一批才看到；任务单完成、失败、被拒绝时你收到 work_order_closed（3.5，D-28、D-76）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, envelopeItems, fauxAssistantMessage, fauxToolCall } from "../src/index.ts";
import { allBatches, allItems, deliveriesTo, requestCount } from "./helpers/g2-identity-mail.ts";

vi.setConfig({ testTimeout: 120_000 });

let sc: Scenario | null = null;
afterEach(async () => {
  await sc?.close();
  sc = null;
});

/** 总管和后端；总管给后端下一张单，后端接受了。 */
async function setupWithAcceptedOrder(title: string): Promise<{ s: Scenario; chief: string; be: string; wo: string }> {
  sc = await Scenario.create({ chief: true, dots: [{ name: "后端", charter: "管后端" }] });
  const s = sc;
  const chief = s.chiefDotId;
  const be = s.dots["后端"]!;
  const { workOrderId } = await s.issueWorkOrder({ title, toDotId: be, acceptanceCriteria: "GET /health 返回 200" });
  await s.dotTool("work_order_update", { workOrderId, status: "working", progress: "开始做了" }, { dotId: be });
  expect(s.get("workOrders", workOrderId)).toMatchObject({ status: "working", dotId: be, issuerDotId: chief, origin: "dot" });
  return { s, chief, be, wo: workOrderId };
}

/** 投给总 Dot、说的是这个专业 Dot 健康状况的平台通知（按先后）。 */
function healthNotices(s: Scenario, chief: string, be: string) {
  return deliveriesTo(s, chief, { kind: "platform_notice" }).filter((x) => x.attrs.dot === be && x.attrs.work_orders !== undefined);
}

describe("场景 65：专业 Dot 出异常", () => {
  it("场景 65：手上有总 Dot 的单时因失控保护暂停，总 Dot 被唤醒；恢复正常的通知不唤醒总 Dot", async () => {
    const { s, chief, be, wo } = await setupWithAcceptedOrder("加一个健康检查接口");
    // 接受不给总 Dot 投递（3.5 的表），所以到这里总 Dot 还没收到过关于后端健康状况的通知。
    expect(healthNotices(s, chief, be)).toEqual([]);

    // 一批里的工具调用上限调到 5，后端的模型一直调 capabilities。
    await s.run("user", { type: "settings.update", payload: { patch: { runaway: { toolCallsPerBatch: 5 } } } });
    s.model.for(be).fallback = () => fauxAssistantMessage(fauxToolCall("capabilities", {}));
    const chiefBefore = requestCount(s, chief);
    await s.tell("看看现在能用哪些工具", { dotId: be });
    await s.settle();
    s.model.for(be).fallback = null;
    expect(s.get("dots", be)).toMatchObject({ status: "paused", pauseReason: "runaway_tool_calls" });

    // 总 Dot 收到一条 pending 的平台通知（attrs dot、work_orders），被唤醒、这一批里就是它。
    const notes = healthNotices(s, chief, be);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ source: "platform", status: "delivered", attrs: { dot: be, work_orders: wo } });
    expect(notes[0]!.text).toContain(`专业 Dot「后端」（${be}）现在暂停：一批里的工具调用次数超过上限，平台自动暂停了它（失控保护）`);
    expect(notes[0]!.text).toContain(`- ${wo}「加一个健康检查接口」[working]`);
    expect(requestCount(s, chief)).toBeGreaterThan(chiefBefore);
    const seen = allItems(s, chief).filter((i) => i.attrs.dot === be && i.attrs.work_orders === wo);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ source: "platform", kind: "platform_notice" });
    expect(seen[0]!.text).toContain("失控保护");

    // 你恢复它：给总 Dot 的"恢复正常"通知是 held 的，不唤醒总 Dot。
    const chiefAfterPause = requestCount(s, chief);
    await s.run("user", { type: "dot.resume", payload: { dotId: be } });
    await s.settle();
    expect(s.get("dots", be).status).toBe("idle");
    const after = healthNotices(s, chief, be);
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ source: "platform", status: "held", attrs: { dot: be, work_orders: wo } });
    expect(after[1]!.text).toContain(`专业 Dot「后端」（${be}）恢复正常了`);
    expect(requestCount(s, chief)).toBe(chiefAfterPause);
  });

  it("场景 65：你手动暂停时总 Dot 不被唤醒，下一批才看到", async () => {
    const { s, chief, be, wo } = await setupWithAcceptedOrder("加一个健康检查接口");
    const chiefBefore = requestCount(s, chief);
    await s.run("user", { type: "dot.pause", payload: { dotId: be, reason: "user" } });
    await s.settle();
    expect(s.get("dots", be)).toMatchObject({ status: "paused", pauseReason: "user" });

    // 通知是 held 的：总 Dot 没有被唤醒。
    const notes = healthNotices(s, chief, be);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ source: "platform", status: "held", attrs: { dot: be, work_orders: wo } });
    expect(notes[0]!.text).toContain(`专业 Dot「后端」（${be}）现在暂停：用户手动暂停了它`);
    expect(requestCount(s, chief)).toBe(chiefBefore);
    expect(s.get("dots", chief).status).toBe("idle");

    // 你给总 Dot 发话：它在这一批里才看到。
    await s.tell("后端那边怎么样了？", { dotId: chief });
    await s.settle();
    expect(requestCount(s, chief)).toBe(chiefBefore + 1);
    const items = envelopeItems(allBatches(s, chief).at(-1)!);
    const notice = items.find((i) => i.attrs.dot === be && i.attrs.work_orders === wo);
    expect(notice).toMatchObject({ source: "platform", kind: "platform_notice" });
    expect(notice!.text).toContain("用户手动暂停了它");
    expect(items.some((i) => i.source === "user" && i.text.includes("后端那边怎么样了"))).toBe(true);
    expect(s.get("deliveries", notes[0]!.id).status).toBe("delivered");
  });

  it("场景 65：任务单完成、失败、被拒绝时你收到 work_order_closed（两种来源都发）；你自己取消的不发；之后手上没有总 Dot 的单时暂停，不通知总 Dot", async () => {
    sc = await Scenario.create({ chief: true, dots: [{ name: "后端", charter: "管后端" }] });
    const s = sc;
    const be = s.dots["后端"]!;
    const order = async (title: string) => (await s.issueWorkOrder({ title, toDotId: be })).workOrderId;
    const done = await order("加健康检查");
    const failed = await order("换数据库");
    const refused = await order("画首页");
    const partial = await order("补文档");
    const userCanceled = await order("清理日志");

    const up = (args: Record<string, unknown>) => s.dotTool("work_order_update", args as never, { dotId: be });
    await up({ workOrderId: done, status: "working" });
    await up({ workOrderId: done, status: "completed", result: "加好了，GET /health 返回 200" });
    await up({ workOrderId: failed, status: "working" });
    await up({ workOrderId: failed, status: "failed", result: "现有数据迁不过去" });
    await up({ workOrderId: refused, status: "rejected", rejectReason: "首页归前端管，不归我" });
    await up({ workOrderId: partial, status: "working" });
    await up({ workOrderId: partial, status: "partially_completed", result: "写了一半" });
    // 你直接交代、后端自己登记的单（来源为用户）也发。
    const mine = await s.dotTool<{ workOrderId: string }>("work_order_open", { title: "看看慢查询" }, { dotId: be });
    await up({ workOrderId: mine.workOrderId, status: "completed", result: "找到两条慢查询" });
    // 你自己取消的不发。
    await s.run("user", { type: "work_order.cancel", payload: { workOrderId: userCanceled, reason: "不用了", by: "user" } });
    await s.settle();

    expect(s.get("workOrders", done).status).toBe("completed");
    expect(s.get("workOrders", failed).status).toBe("failed");
    expect(s.get("workOrders", refused).status).toBe("rejected");
    expect(s.get("workOrders", userCanceled).status).toBe("canceled");
    const closed = s.find("notifications", { kind: "work_order_closed" });
    const byOrder = new Map(closed.map((n) => [n.workOrderId, n]));
    expect(closed).toHaveLength(5);
    expect([...byOrder.keys()].sort()).toEqual([done, failed, refused, partial, mine.workOrderId].sort());
    expect(byOrder.has(userCanceled)).toBe(false);
    for (const n of closed) expect(n.dotId).toBe(be);

    expect(byOrder.get(done)).toMatchObject({ title: `任务单「加健康检查」（${done}）已完成` });
    expect(byOrder.get(done)!.body).toContain("结果：加好了，GET /health 返回 200");
    expect(byOrder.get(done)!.body).toContain("这张单是总 Dot「总管」下发的，结果已经交给它");
    expect(byOrder.get(failed)).toMatchObject({ title: `任务单「换数据库」（${failed}）失败了` });
    expect(byOrder.get(failed)!.body).toContain("结果：现有数据迁不过去");
    expect(byOrder.get(refused)).toMatchObject({ title: `任务单「画首页」（${refused}）被拒绝了` });
    expect(byOrder.get(refused)!.body).toContain("拒绝理由：首页归前端管，不归我");
    expect(byOrder.get(partial)).toMatchObject({ title: `任务单「补文档」（${partial}）部分完成` });
    expect(byOrder.get(mine.workOrderId)).toMatchObject({ title: `任务单「看看慢查询」（${mine.workOrderId}）已完成` });
    expect(byOrder.get(mine.workOrderId)!.body).not.toContain("总 Dot");

    // "手上有总 Dot 的单时"才唤醒总 Dot（3.5）：总 Dot 下发的单都已经结束，后端手上只剩一张你交代的单，
    // 这时它因失控保护暂停，总 Dot 收不到通知、也不被唤醒。
    const chief = s.chiefDotId;
    const stillOpen = await s.dotTool<{ workOrderId: string }>("work_order_open", { title: "再看看索引" }, { dotId: be });
    expect(s.get("workOrders", stillOpen.workOrderId)).toMatchObject({ status: "working", origin: "user" });
    await s.run("user", { type: "settings.update", payload: { patch: { runaway: { toolCallsPerBatch: 5 } } } });
    s.model.for(be).fallback = () => fauxAssistantMessage(fauxToolCall("capabilities", {}));
    const chiefBefore = requestCount(s, chief);
    await s.tell("看看现在能用哪些工具", { dotId: be });
    await s.settle();
    s.model.for(be).fallback = null;
    expect(s.get("dots", be)).toMatchObject({ status: "paused", pauseReason: "runaway_tool_calls" });
    expect(healthNotices(s, chief, be)).toEqual([]);
    expect(requestCount(s, chief)).toBe(chiefBefore);
  });
});
