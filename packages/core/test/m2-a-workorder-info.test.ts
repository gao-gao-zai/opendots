// SPDX-License-Identifier: GPL-3.0-or-later
// A 块：任务单结束时停下挂在上面的信息搜集任务（m2-spec 2.4）。stopInfoTasksOf 是 D 块的，这里换成假的实现，只看调用和去向的写法。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InfoTaskStopOutcome } from "../src/handlers/info.ts";
import { accept, createOrder, deliveriesOf, openOrder, setupA, update } from "./m2-a-helpers.ts";

const outcomes: InfoTaskStopOutcome[] = [
  { infoTaskId: "inf_a", before: "queued", outcome: "stopped" },
  { infoTaskId: "inf_b", before: "running", outcome: "stopping" },
];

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
    stop.mockImplementation(() => outcomes);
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
    stop.mockImplementation(() => outcomes);
    a.s.run("user", { type: "work_order.cancel", payload: { workOrderId: id, reason: "不要了" } });
    const notice = deliveriesOf(a.s, a.spec, "platform_notice").filter((x) => x.attrs.work_order === id)[0]!;
    expect(notice.text).toContain("它名下的信息搜集任务：");
    expect(notice.text).toContain("- inf_a：还没开始，已停止。");
    expect(notice.text).toContain("- inf_b：正在停止");
  });
});
