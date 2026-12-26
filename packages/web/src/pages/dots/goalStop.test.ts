// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it, vi } from "vitest";
import { ApiRequestError, type ApiClient } from "../../api/client.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { goalFollowUp } from "./goalIntent.ts";
import { stopRequest, stopSender } from "./goalStop.ts";

const order = workOrder({ id: "a", managed: { members: ["a"], goalId: "g", goalTitle: "交付", revision: 1,
  paused: false, history: [], dependsOn: [], scope: { kind: "materials" }, criteria: [{ id: "c", title: "通过", status: "pending" }],
} });

it("selected explicit stops skip preview; revisions, restrictions and unclassified additions first pause", () => {
  for (const text of ["先别继续", "先别继续，是否已经发出？", "先别继续，会影响其他项目吗？",
    "先别继续，其他任务已经暂停", "先别继续，“暂停其他任务”是什么意思？"])
    expect(goalFollowUp(text)).toMatchObject({ intent: { action: "pause" }, stop: { kind: "pause", whole: false } });
  for (const text of ["先别写代码，进度怎么样了？", "先别写代码，解释一下方案", "先别写代码，解释一下 `build` 的结果",
    "只分析不写代码，是否已经发出？", "仅研究不执行，能否解释一下？", "只分析，不修改文件，是否可行？", "不要发布了，只打包", "把发布改成只打包"])
    expect(goalFollowUp(text), text).toMatchObject({ intent: { action: "revise" }, stop: { kind: "change" } });
  expect(goalFollowUp("补充一条要求：先核对来源")).toMatchObject({ intent: { action: "extend" }, stop: { kind: "change" } });
  for (const text of ["刚才那个版本发了吗？", "举例“先别做”", "把全局并发设为 4", "暂停 A 然后取消 B", "你好"])
    expect(goalFollowUp(text).stop, text).toBeNull();
  expect(goalFollowUp("取消本单")).toMatchObject({ intent: { action: "cancel" }, stop: null });
});

it("single stops never expand to siblings; whole-goal requests need every current member", () => {
  const withSibling = { ...order, managed: { ...order.managed!, members: ["a", "b"] } };
  const single = stopRequest("context", withSibling, [withSibling]);
  expect(single.spec).toMatchObject({ path: "/work-orders/a/control", body: { action: "pause", revision: 1 } });
  expect(() => stopRequest("context", withSibling, [withSibling], true)).toThrow("完整核实");
  expect(single.key).toBe(stopRequest("context", order, [order]).key);
  expect(single.key).not.toBe(stopRequest("new-session", order, [order]).key);
  expect(single.key).not.toBe(stopRequest("context", { ...order, dotId: "other" }, [order]).key);
});

it("manual retry after an unknown result reuses the original id and payload across a refreshed revision", async () => {
  const command = vi.fn<ApiClient["command"]>().mockRejectedValueOnce(new ApiRequestError(0, "network", "offline"))
    .mockResolvedValue({ commandId: "same", sequence: 1, result: { revision: 2 } });
  const sender = stopSender(command, () => "same");
  await expect(sender.send(stopRequest("context", order, [order]))).rejects.toThrow("offline");
  const refreshed = { ...order, managed: { ...order.managed!, revision: 2, paused: true } };
  await sender.send(stopRequest("context", refreshed, [refreshed]));
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[0]).toEqual(command.mock.calls[1]);
  expect(command.mock.calls[1]?.[2]).toEqual({ action: "pause", revision: 1 });
  expect(sender.unresolved(stopRequest("context", order, [order]).key)).toBe(false);
});

it("double submission shares the in-flight receipt; an unknown result does not block another emergency stop", async () => {
  let reject!: (error: Error) => void;
  const command = vi.fn<ApiClient["command"]>().mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }))
    .mockResolvedValue({ commandId: "second", sequence: 2 });
  let number = 0;
  const sender = stopSender(command, () => "stop-" + ++number);
  const request = stopRequest("context", order, [order]);
  const first = sender.send(request);
  expect(sender.send(request)).toBe(first);
  reject(new ApiRequestError(0, "network", "lost"));
  await expect(first).rejects.toThrow("lost");
  const other = { ...order, id: "b", managed: { ...order.managed!, members: ["b"] } };
  await sender.send(stopRequest("context", other, [other]));
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[0]?.[3]).toBe("stop-1");
  expect(command.mock.calls[1]?.[3]).toBe("stop-2");
  expect(command.mock.calls[1]?.[1]).toBe("/work-orders/b/control");
  expect(sender.unresolved(request.key)).toBe(true);
  await sender.send(request);
  expect(command.mock.calls[2]).toEqual(command.mock.calls[0]);
});

it("an old stop receipt cannot acknowledge a resumed revision", async () => {
  const command = vi.fn<ApiClient["command"]>().mockRejectedValueOnce(new ApiRequestError(0, "network", "lost"))
    .mockResolvedValue({ commandId: "old", sequence: 1, result: { revision: 2 } });
  const sender = stopSender(command);
  await expect(sender.send(stopRequest("context", order, [order]))).rejects.toThrow("lost");
  const resumed = { ...order, managed: { ...order.managed!, revision: 3 } };
  const request = stopRequest("context", resumed, [resumed]);
  await expect(sender.send(request)).rejects.toThrow("原版本");
  expect(sender.unresolved(request.key)).toBe(false);
  await sender.send(request);
  expect(command.mock.calls[2]?.[2]).toEqual({ action: "pause", revision: 3 });
  expect(command.mock.calls[2]?.[3]).not.toBe(command.mock.calls[0]?.[3]);
});
