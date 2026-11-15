// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 61（design.md 6.4、D-105）：计划里某一步的依赖全部完成后，平台提醒 Dot 可以开始下一步；
// 每一步只提醒一次，不相关的计划更新不再提醒。派不派由 Dot 决定，平台不自动派活。
import { afterEach, expect, test } from "vitest";
import { Scenario, allText } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const steps = (a: string, b: string, notes?: string): Record<string, string>[] => [
  { id: "s1", title: "设计接口", status: a },
  { id: "s2", title: "写数据库迁移", status: b },
  { id: "s3", title: "写页面", ...(notes ? { notes } : {}) },
];

test("场景 61：最后一个依赖完成时，Dot 被唤醒，收到一条计划依赖满足提醒；之后不再重复", async () => {
  s = await Scenario.create();
  const sc = s;
  const wo = await sc.dotTool<{ workOrderId: string }>("work_order_open", {
    title: "加登录",
    description: "给网站加登录",
    plan: [
      { id: "s1", title: "设计接口" },
      { id: "s2", title: "写数据库迁移" },
      { id: "s3", title: "写页面", dependsOn: ["s1", "s2"] },
    ],
  });
  const plan = (st: ReturnType<typeof steps>) => sc.dotTool("plan_update", { workOrderId: wo.workOrderId, steps: st });

  await plan(steps("done", "in_progress"));
  expect(sc.deliveries({ kind: "plan_dependency_ready" })).toEqual([]);

  await plan(steps("done", "done"));
  await sc.settle();
  const ready = sc.one("deliveries", { kind: "plan_dependency_ready" });
  expect(ready).toMatchObject({ source: "platform", status: "delivered", attrs: { work_order: wo.workOrderId, steps: "s3" } });
  // 提醒送进了 Dot 的上下文。
  const seen = sc.model.requests.map(allText).join("\n");
  expect(seen).toContain("kind=plan_dependency_ready");
  expect(seen).toContain("第 3 步「写页面」（s3）");
  // 平台不自动派活。
  expect(sc.find("agents")).toEqual([]);

  // 不相关的更新、依赖退回再完成：都不再提醒。
  await plan(steps("done", "done", "等设计评审"));
  await plan(steps("done", "in_progress"));
  await plan(steps("done", "done"));
  expect(sc.deliveries({ kind: "plan_dependency_ready" })).toHaveLength(1);
});
