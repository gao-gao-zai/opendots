// SPDX-License-Identifier: GPL-3.0-or-later
// A 块：任务单结束时停下挂在上面的信息搜集任务（m2-spec 2.4）。stopInfoTasksOf 是 D 块的，这里换成假的实现，只看调用和去向的写法。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InfoTaskStopOutcome } from "../src/handlers/info.ts";
import { accept, createOrder, deliveriesOf, openOrder, setupA, update } from "./m2-a-helpers.ts";

/** 登记在 dotId 名下的两个任务的去向。 */
function outcomesOf(dotId: string): InfoTaskStopOutcome[] {
  return [
    { infoTaskId: "inf_a", dotId, before: "queued", outcome: "stopped" },
    { infoTaskId: "inf_b", dotId, before: "running", outcome: "stopping" },
  ];
}

const stop = vi.hoisted(() => vi.fn((_d: unknown, _workOrderId: string): unknown[] => []));

vi.mock("../src/handlers/info.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/handlers/info.ts")>();
  return { ...mod, stopInfoTasksOf: stop };
});

beforeEach(() => {
  stop.mockReset();
  stop.mockImplementation(() => []);
});

describe("任务单结束时停下信息搜集任务", () => {
  it("Dot 自己结束的：去向写进 work_order_update 的工具结果；没结束不调", () => {
    const a = setupA();
    const id = openOrder(a.s, a.spec);
    update(a.s, a.spec, id, { progress: "一半" });
    expect(stop).not.toHaveBeenCalled();
    stop.mockImplementation(() => outcomesOf(a.spec));
    const r = update(a.s, a.spec, id, { status: "completed", result: "好了" });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop.mock.calls[0]![1]).toBe(id);
    const infos = (r as { result: { infoTasks: { infoTaskId: string; status: string; note: string }[] } }).result.infoTasks;
    expect(infos.map((x) => [x.infoTaskId, x.status])).toEqual([
      ["inf_a", "stopped"],
      ["inf_b", "stopping"],
    ]);
    expect(infos[1]!.note).toContain("info_read");
  });

  it("没有信息搜集任务时结果和 M1 一样", () => {
    const a = setupA();
    const id = openOrder(a.s, a.spec);
    const r = update(a.s, a.spec, id, { status: "failed", result: "没成" });
    expect((r as { result: unknown }).result).toEqual({ workOrderId: id, status: "failed" });
  });

  it("拒绝也算结束；取消时去向并进给专业 Dot 的那条平台通知", () => {
    const a = setupA();
    const rej = createOrder(a.s, a.chief, a.spec);
    update(a.s, a.spec, rej, { status: "rejected", rejectReason: "不做" });
    expect(stop.mock.calls.map((c) => c[1])).toEqual([rej]);

    const id = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, id);
    stop.mockImplementation(() => outcomesOf(a.spec));
    a.s.run("user", { type: "work_order.cancel", payload: { workOrderId: id, reason: "不要了" } });
    const notice = deliveriesOf(a.s, a.spec, "platform_notice").filter((x) => x.attrs.work_order === id)[0]!;
    expect(notice.text).toContain("它名下的信息搜集任务：");
    expect(notice.text).toContain("- inf_a：还没开始，已停止。");
    expect(notice.text).toContain("- inf_b：正在停止");
  });

  it("总 Dot 自己挂在单上的任务：专业 Dot 结束单时另投一条平台通知给总 Dot，不写进专业 Dot 的工具结果", () => {
    const a = setupA();
    const id = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, id);
    stop.mockImplementation(() => [
      { infoTaskId: "inf_s", dotId: a.spec, before: "queued", outcome: "stopped" },
      { infoTaskId: "inf_c", dotId: a.chief, before: "running", outcome: "stopping" },
    ]);
    const r = update(a.s, a.spec, id, { status: "completed", result: "好了" });
    const infos = (r as { result: { infoTasks: { infoTaskId: string }[] } }).result.infoTasks;
    expect(infos.map((x) => x.infoTaskId)).toEqual(["inf_s"]);
    const kinds = deliveriesOf(a.s, a.chief).filter((x) => x.attrs.work_order === id).map((x) => x.kind);
    expect(kinds).toEqual(["work_order_result", "platform_notice"]);
    const notice = deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.work_order === id)[0]!;
    expect(notice.source).toBe("platform");
    expect(notice.text).toContain("你挂在这张单上的信息搜集任务：");
    expect(notice.text).toContain("- inf_c：正在停止");
    expect(notice.text).not.toContain("inf_s");
  });

  it("给总 Dot 的那条平台通知：结果过了总闸改成 held 时跟着 held，不单独唤醒它；状态写中文", () => {
    const a = setupA();
    a.s.run("user", { type: "settings.update", payload: { patch: { dots: { dotWakesPerHour: 1 } } } });
    const id = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, id);
    // 先来一条受阻的更新（source=dot），用掉这一小时的名额。
    expect(update(a.s, a.spec, id, { blockedReason: "等接口" }).ok).toBe(true);
    stop.mockImplementation(() => [{ infoTaskId: "inf_c", dotId: a.chief, before: "running", outcome: "stopping" }]);
    update(a.s, a.spec, id, { status: "completed", result: "好了" });
    const mine = deliveriesOf(a.s, a.chief).filter((x) => x.attrs.work_order === id);
    const result = mine.find((x) => x.kind === "work_order_result")!;
    const notice = mine.find((x) => x.kind === "platform_notice")!;
    expect(result.status).toBe("held");
    expect(notice.status).toBe("held");
    expect(notice.text).toContain("已经结束：已完成。");
    expect(notice.text).not.toContain("completed");
  });

  it("总 Dot 取消的：它自己的任务写进 work_order_cancel 的工具结果；你取消的：写进给总 Dot 的那条通知", () => {
    const a = setupA();
    const mixed = () => [
      { infoTaskId: "inf_s", dotId: a.spec, before: "queued" as const, outcome: "stopped" as const },
      { infoTaskId: "inf_c", dotId: a.chief, before: "awaiting_approval" as const, outcome: "stopped" as const },
    ];
    const id = createOrder(a.s, a.chief, a.spec);
    stop.mockImplementation(mixed);
    const r = a.s.run("dot", { type: "work_order.cancel", payload: { workOrderId: id, by: "dot", dotId: a.chief, reason: "换方案" } as never });
    expect(r.result).toEqual({ workOrderId: id, status: "canceled", infoTasks: [{ infoTaskId: "inf_c", status: "stopped", note: "还在等用户批准，已停止。" }] });
    const specNotice = deliveriesOf(a.s, a.spec, "platform_notice").filter((x) => x.attrs.work_order === id)[0]!;
    expect(specNotice.text).toContain("- inf_s：还没开始，已停止。");
    expect(specNotice.text).not.toContain("inf_c");
    expect(deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.work_order === id)).toEqual([]);

    const id2 = createOrder(a.s, a.chief, a.spec);
    stop.mockImplementation(mixed);
    const r2 = a.s.run("user", { type: "work_order.cancel", payload: { workOrderId: id2, reason: "不要了" } });
    expect(r2.result).toEqual({ workOrderId: id2, status: "canceled" });
    const chiefNotices = deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.work_order === id2);
    expect(chiefNotices).toHaveLength(1);
    expect(chiefNotices[0]!.text).toContain("用户取消了你下发给");
    expect(chiefNotices[0]!.text).toContain("- inf_c：还在等用户批准，已停止。");
  });
});
