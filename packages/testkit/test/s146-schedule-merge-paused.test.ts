// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 146（m5-spec 7.5、12.4；不变量 19）：Dot 暂停时同一个任务连续到点 → 只留一条没送达的（pending），前一条 dropped，
// 错过的次数累加到留下的那条里；你恢复 Dot 后它只看到一条。删掉任务时没送达的那条也撤掉。
import { afterEach, expect, test } from "vitest";
import { Scenario } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;

test("场景 146：Dot 暂停时每小时到点 3 次：只留最后一条 pending（错过 2 次），前两条 dropped；恢复后送进去一条", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  const ok = (await sc.run("user", {
    type: "schedule.create",
    payload: { dotId: dot, title: "盯日志", instruction: "看一眼日志", schedule: { kind: "interval", everyMinutes: 60 }, timezone: "UTC" },
  })) as { scheduleId: string; nextRunAt: string };
  await sc.run("user", { type: "dot.pause", payload: { dotId: dot } });
  await sc.settle();
  expect(sc.get("dots", dot)).toMatchObject({ status: "paused", pauseReason: "user" });

  // 3 小时多一点：到点 3 次（巡检按 30 秒一步推）。
  await sc.advanceBy(3 * 60 * MIN + MIN);
  const all = sc.deliveries({ dotId: dot, kind: "scheduled_task" });
  expect(all).toHaveLength(3);
  const undelivered = all.filter((x) => x.status === "pending" || x.status === "held");
  expect(undelivered).toHaveLength(1);
  expect(undelivered[0]!.status).toBe("pending");
  expect(undelivered[0]!.attrs.missed).toBe("2");
  const dropped = all.filter((x) => x.status === "dropped");
  expect(dropped).toHaveLength(2);
  expect(dropped.every((x) => x.droppedReason === "被同一定时任务的新一次替换")).toBe(true);
  expect(sc.get("scheduledTasks", ok.scheduleId)).toMatchObject({ firedCount: 3, missedCount: 2, lastDeliveryId: undelivered[0]!.id });
  // 你手动暂停的 Dot：到点不会让它恢复。
  expect(sc.get("dots", dot).status).toBe("paused");

  // 你恢复：送进去的只有那一条。
  const before = sc.model.for(dot).payloads.length;
  await sc.run("user", { type: "dot.resume", payload: { dotId: dot } });
  await sc.settle();
  expect(sc.get("deliveries", undelivered[0]!.id).status).toBe("delivered");
  const after = sc.model.for(dot).payloads;
  expect(after.length).toBeGreaterThan(before);
  // 最后一次请求的上下文里，这条指令只出现一次（被替换掉的两条没送进去）。
  expect(JSON.stringify(after.at(-1)!.context.messages).split("看一眼日志").length - 1).toBe(1);
});

test("场景 146：Dot 暂停时你删掉任务：没送达的那条撤掉，恢复后不送", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  const ok = (await sc.run("user", {
    type: "schedule.create",
    payload: { dotId: dot, title: "盯日志", instruction: "看一眼日志", schedule: { kind: "interval", everyMinutes: 60 }, timezone: "UTC" },
  })) as { scheduleId: string };
  await sc.run("user", { type: "dot.pause", payload: { dotId: dot } });
  await sc.advanceBy(60 * MIN + MIN);
  const [one] = sc.deliveries({ dotId: dot, kind: "scheduled_task" });
  expect(one!.status).toBe("pending");
  await sc.run("user", { type: "schedule.delete", payload: { scheduleId: ok.scheduleId } });
  expect(sc.get("deliveries", one!.id)).toMatchObject({ status: "dropped", droppedReason: "定时任务已撤销" });
  expect(sc.get("scheduledTasks", ok.scheduleId)).toMatchObject({ status: "deleted", nextRunAt: null });
  await sc.run("user", { type: "dot.resume", payload: { dotId: dot } });
  await sc.advanceBy(2 * 60 * MIN, 5 * MIN);
  expect(sc.deliveries({ dotId: dot, kind: "scheduled_task" })).toHaveLength(1);
});
