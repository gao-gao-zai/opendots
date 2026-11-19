// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 145（m5-spec 7.4、12.4）：停机错过。catchUp: once 只投一次，附错过次数；skip 只记；一次性任务被跳过 → ended 并通知你。
// 投完之后再崩溃重启：不重复投递（命令编号按任务的 seq 固定，seq 已经往前走了）。
import type { Schedule } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

async function create(sc: Scenario, title: string, schedule: Schedule, catchUp: "once" | "skip"): Promise<string> {
  const r = (await sc.run("user", { type: "schedule.create", payload: { dotId: sc.dotId, title, instruction: `${title}的指令`, schedule, timezone: "UTC", catchUp } })) as {
    scheduleId: string;
  };
  return r.scheduleId;
}

test("场景 145：停机 3 天：once 只补投一次（错过 2 次）；skip 只记；一次性的 skip 结束并通知你；投完崩溃重启不重复投", async () => {
  s = await Scenario.create();
  let sc = s;
  const dot = sc.dotId;
  const once = await create(sc, "每天看 CI", { kind: "daily", times: ["09:10"] }, "once");
  const skip = await create(sc, "每天看日志", { kind: "daily", times: ["09:10"] }, "skip");
  const single = await create(sc, "提醒一次", { kind: "once", at: "2026-11-16T09:10" }, "skip");
  await sc.settle();

  // 平台停 3 天（从 11-15 09:00 停到 11-18 09:00）：中间三个 09:10 都错过了。
  s = await sc.restart({ beforeStart: () => sc.clock!.advance(3 * DAY) });
  sc = s;
  await sc.advanceBy(2 * MIN);

  const dl = sc.deliveries({ dotId: dot, kind: "scheduled_task" });
  // 只有 once 的那个投了一次，附错过的次数（应发生 3 次，投 1 次，错过 2 次）。
  expect(dl).toHaveLength(1);
  expect(dl[0]).toMatchObject({ source: "user", text: "每天看 CI的指令" });
  expect(dl[0]!.attrs).toMatchObject({ schedule: once, due: "2026-11-15T09:10:00.000Z", missed: "2", next: "2026-11-18T09:10:00.000Z" });
  expect(Number(dl[0]!.attrs.late_min)).toBeGreaterThan(2 * 24 * 60);
  expect(sc.get("scheduledTasks", once)).toMatchObject({ status: "active", firedCount: 1, missedCount: 2, nextRunAt: "2026-11-18T09:10:00.000Z", seq: 1 });
  // skip：不投递，只记错过的次数，下一次照常排。
  expect(sc.get("scheduledTasks", skip)).toMatchObject({ status: "active", firedCount: 0, missedCount: 3, nextRunAt: "2026-11-18T09:10:00.000Z" });
  // 一次性的 skip：结束，通知你。
  expect(sc.get("scheduledTasks", single)).toMatchObject({ status: "ended", nextRunAt: null, firedCount: 0, missedCount: 1 });
  const missed = sc.find("notifications", { kind: "schedule_missed" });
  expect(missed).toHaveLength(1);
  expect(missed[0]).toMatchObject({ dotId: dot, id: `ntf:schedule_missed:${single}` });

  // 投完之后崩溃重启：看门狗重新检查，任务的 seq 已经往前走了，不重复投。
  s = await sc.restart({ crash: true });
  sc = s;
  await sc.advanceBy(2 * MIN);
  expect(sc.deliveries({ dotId: dot, kind: "scheduled_task" })).toHaveLength(1);
  expect(sc.find("notifications", { kind: "schedule_missed" })).toHaveLength(1);

  // 当天 09:10 照常：once 的投第二次（错过 0 次），skip 的按时到点也投。
  await sc.advanceBy(10 * MIN);
  const after = sc.deliveries({ dotId: dot, kind: "scheduled_task" });
  expect(after).toHaveLength(3);
  const today = after.filter((x) => x.attrs.due === "2026-11-18T09:10:00.000Z");
  expect(today.map((x) => x.attrs.schedule).sort()).toEqual([once, skip].sort());
  expect(today.every((x) => x.attrs.missed === "0")).toBe(true);
});

test("场景 145：短暂停机没超过宽限（一次巡检间隔）：按时投递，不算错过", async () => {
  s = await Scenario.create();
  let sc = s;
  const dot = sc.dotId;
  const t = await create(sc, "看一眼", { kind: "daily", times: ["09:05"] }, "skip");
  // 09:00 停，09:05:10 起来：晚了几秒，在宽限里。
  s = await sc.restart({ beforeStart: () => sc.clock!.advance(5 * MIN + 10_000) });
  sc = s;
  await sc.advanceBy(MIN);
  const dl = sc.deliveries({ dotId: dot, kind: "scheduled_task" });
  expect(dl).toHaveLength(1);
  expect(dl[0]!.attrs).toMatchObject({ schedule: t, missed: "0" });
  expect(sc.get("scheduledTasks", t)).toMatchObject({ firedCount: 1, missedCount: 0 });
});
