// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 147（m5-spec 7.2、12.4）：夏令时（America/New_York）。春天的空档（02:00～03:00 不存在）往后挪一小时，
// 秋天的重叠（01:00～02:00 有两次）只触发一次（取前一次）；之后的每天按当地时间照常。
// 时间计算本身的大量随机比对在 core/test/m5-c-schedule.test.ts（对照 Temporal）。
import { afterEach, expect, test } from "vitest";
import { ManualClock, Scenario } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;
const NY = "America/New_York";

async function daily(sc: Scenario, time: string): Promise<{ scheduleId: string; nextRunAt: string }> {
  return (await sc.run("user", {
    type: "schedule.create",
    payload: { dotId: sc.dotId, title: `每天 ${time}`, instruction: `到 ${time} 了`, schedule: { kind: "daily", times: [time] }, timezone: NY },
  })) as { scheduleId: string; nextRunAt: string };
}

test("场景 147：春天 2026-03-08 的 02:30 不存在：挪到 03:30（EDT，07:30Z）触发一次；第二天 02:30 EDT（06:30Z）", async () => {
  // 当地 00:00 EST。
  s = await Scenario.create({ clock: new ManualClock("2026-03-08T05:00:00.000Z") });
  const sc = s;
  const t = await daily(sc, "02:30");
  expect(t.nextRunAt).toBe("2026-03-08T07:30:00.000Z");
  // 推到 07:29Z：还没到。
  await sc.advanceBy(2 * 60 * MIN + 29 * MIN, 5 * MIN);
  expect(sc.deliveries({ dotId: sc.dotId, kind: "scheduled_task" })).toHaveLength(0);
  await sc.advanceBy(3 * MIN);
  const dl = sc.deliveries({ dotId: sc.dotId, kind: "scheduled_task" });
  expect(dl).toHaveLength(1);
  expect(dl[0]!.attrs).toMatchObject({ due: "2026-03-08T07:30:00.000Z", missed: "0", next: "2026-03-09T06:30:00.000Z" });
  expect(sc.get("scheduledTasks", t.scheduleId).nextRunAt).toBe("2026-03-09T06:30:00.000Z");
  // 第二天 06:30Z（当地 02:30 EDT）。
  await sc.advanceBy(22 * 60 * MIN + 50 * MIN, 10 * MIN);
  expect(sc.deliveries({ dotId: sc.dotId, kind: "scheduled_task" })).toHaveLength(1);
  await sc.advanceBy(10 * MIN);
  const two = sc.deliveries({ dotId: sc.dotId, kind: "scheduled_task" });
  expect(two.map((x) => x.attrs.due).sort()).toEqual(["2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z"]);
});

test("场景 147：秋天 2026-11-01 的 01:30 有两次：只在前一次（EDT，05:30Z）触发；第二次（EST，06:30Z）不再触发；第二天 01:30 EST（06:30Z）", async () => {
  // 当地 00:00 EDT。
  s = await Scenario.create({ clock: new ManualClock("2026-11-01T04:00:00.000Z") });
  const sc = s;
  const t = await daily(sc, "01:30");
  expect(t.nextRunAt).toBe("2026-11-01T05:30:00.000Z");
  // 推到 07:00Z：两次 01:30 都过去了。
  await sc.advanceBy(3 * 60 * MIN);
  const dl = sc.deliveries({ dotId: sc.dotId, kind: "scheduled_task" });
  expect(dl).toHaveLength(1);
  expect(dl[0]!.attrs).toMatchObject({ due: "2026-11-01T05:30:00.000Z", missed: "0", next: "2026-11-02T06:30:00.000Z" });
  expect(sc.get("scheduledTasks", t.scheduleId)).toMatchObject({ firedCount: 1, missedCount: 0, nextRunAt: "2026-11-02T06:30:00.000Z" });
});
