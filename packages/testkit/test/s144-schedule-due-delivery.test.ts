// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 144（m5-spec 7.4、7.5、12.4；不变量 19）：到点 → 巡检 schedule_due → 投递 kind=scheduled_task、来源等于指令的作者；
// 空闲的 Dot 被唤醒；同一个命令编号重复提交不重复投递，旧 version 的晚到命令也不投递。
import { ids } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;

test("场景 144：你建的任务到点投给 Dot（来源是你），Dot 被唤醒处理；下一次排到明天；重复提交同一编号只投一次", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  const ok = (await sc.run("user", {
    type: "schedule.create",
    payload: { dotId: dot, title: "看 CI", instruction: "看一眼 CI 有没有挂", schedule: { kind: "daily", times: ["09:10"] }, timezone: "UTC" },
  })) as { scheduleId: string; nextRunAt: string };
  expect(ok.nextRunAt).toBe("2026-11-15T09:10:00.000Z");
  await sc.settle();
  const turnsBefore = sc.find("dotTurns", { dotId: dot }).length;
  // 还没到点：不投递。
  await sc.advanceBy(9 * MIN);
  expect(sc.deliveries({ dotId: dot, kind: "scheduled_task" })).toHaveLength(0);
  // 过了 09:10，巡检（30 秒一次）发现到点。
  await sc.advanceBy(2 * MIN);
  const dl = sc.deliveries({ dotId: dot, kind: "scheduled_task" });
  expect(dl).toHaveLength(1);
  expect(dl[0]).toMatchObject({ source: "user", text: "看一眼 CI 有没有挂", status: "delivered" });
  expect(dl[0]!.attrs).toMatchObject({ schedule: ok.scheduleId, due: "2026-11-15T09:10:00.000Z", missed: "0", late_min: "0", next: "2026-11-16T09:10:00.000Z" });
  // 空闲的 Dot 被唤醒，这一轮看到了指令。
  expect(sc.find("dotTurns", { dotId: dot }).length).toBeGreaterThan(turnsBefore);
  expect(JSON.stringify(sc.model.for(dot).payloads.at(-1))).toContain("看一眼 CI 有没有挂");
  const t = sc.get("scheduledTasks", ok.scheduleId);
  expect(t).toMatchObject({ status: "active", nextRunAt: "2026-11-16T09:10:00.000Z", seq: 1, firedCount: 1, missedCount: 0, lastDeliveryId: dl[0]!.id });

  // 同一编号重复提交（看门狗重启后重新检查、重放）：总线去重，不重复投递。
  const id = ids.watchdog("schedule_due", ok.scheduleId, 0);
  const again = await sc.try("watchdog", { type: "watchdog.fire", payload: { rule: "schedule_due", objectId: ok.scheduleId, version: 0, repeat: null } }, id);
  expect(again.status).not.toBe("rejected");
  // 旧 version、换了编号的晚到命令：任务已经往前走了，只记 timer.skipped。
  const late = await sc.try("watchdog", { type: "watchdog.fire", payload: { rule: "schedule_due", objectId: ok.scheduleId, version: 0, repeat: null } }, `${id}:late`);
  expect(late.status).toBe("accepted");
  await sc.settle();
  expect(sc.deliveries({ dotId: dot, kind: "scheduled_task" })).toHaveLength(1);
  expect(sc.events("watchdog.fired").filter((e) => (e.payload as { objectId: string }).objectId === ok.scheduleId)).toHaveLength(1);
  expect(sc.get("scheduledTasks", ok.scheduleId)).toMatchObject({ seq: 1, firedCount: 1 });

  // 第二天同一时间再投一次。看门狗每次检查完再排下一次（30 秒后），推进的步子大了检查就落在步子开头：先大步推到快到点，再按 30 秒推。
  await sc.advanceBy(23 * 60 * MIN + 50 * MIN, 5 * MIN);
  expect(sc.deliveries({ dotId: dot, kind: "scheduled_task" })).toHaveLength(1);
  await sc.advanceBy(15 * MIN);
  const two = sc.deliveries({ dotId: dot, kind: "scheduled_task" });
  expect(two).toHaveLength(2);
  expect(two.map((x) => x.attrs.due).sort()).toEqual(["2026-11-15T09:10:00.000Z", "2026-11-16T09:10:00.000Z"]);
});

test("场景 144：Dot 申请、你原样批的任务，到点投递的来源是 Dot（不挂 platform）", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  const r = await sc.dotTool<{ requestId: string }>("schedule_request", {
    action: "create",
    title: "提醒",
    instruction: "提醒自己整理笔记",
    schedule: { kind: "once", at: "2026-11-15T10:00" },
    timezone: "UTC",
    reason: "怕忘",
  });
  const ok = (await sc.run("user", { type: "schedule.create", payload: { fromRequestId: r.requestId } })) as { scheduleId: string };
  await sc.advanceBy(61 * MIN, MIN);
  const dl = sc.deliveries({ dotId: dot, kind: "scheduled_task" });
  expect(dl).toHaveLength(1);
  expect(dl[0]).toMatchObject({ source: "dot", text: "提醒自己整理笔记" });
  expect(dl[0]!.attrs.next).toBe("");
  // 一次性的：执行完就结束。
  expect(sc.get("scheduledTasks", ok.scheduleId)).toMatchObject({ status: "ended", nextRunAt: null, firedCount: 1 });
});
