// SPDX-License-Identifier: GPL-3.0-or-later
import type { ConfigOperation } from "@opendots/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { links, parseHash } from "../../lib/router.ts";
import { ChangeCard } from "./ConfigChanges.tsx";

const op: ConfigOperation = {
  id: "op", workOrderId: "task", dotId: "dot", revision: 1, field: "patrolIntervalMin",
  before: null, after: 30, effectiveBefore: 15, effectiveAfter: 30, digest: "a".repeat(64),
  expires: Date.now() + 60000, verified: false, restoreOf: null, status: "pending",
};
const render = (part: Partial<ConfigOperation> = {}) => renderToStaticMarkup(
  <ChangeCard name="开发" item={{ ...op, ...part }} busy={false} canRestore={false} send={async () => {}} />,
);
it("主控从受管任务进入配置页，确认卡区分继承、全局风险和失效", () => {
  expect(parseHash(links.settings("config-changes", "task"))).toMatchObject({ section: "config-changes", itemId: "task" });
  expect(render()).toContain("沿用全局值（15 分钟）");
  expect(render()).not.toContain('type="password"');
  expect(render({ field: "maxConcurrentAgents", before: 2 })).toContain('type="password"');
  for (const status of ["saved", "conflict", "rejected", "expired"] as const) {
    expect(render({ status })).not.toContain("批准并应用");
  }
  expect(render({ expires: 1 })).not.toContain("批准并应用");
  expect(render({ status: "saved", verified: true })).toContain("重新授权");
  expect(render({ status: "saved", verified: false })).toContain("预览恢复差异");
});

it("每项全局设置都显示真实单位和影响范围，恢复卡同样要求独立验证", () => {
  for (const [field, unit, impact] of [
    ["patrol.intervalMin", "分钟", "沿用默认值的专业 Dot"],
    ["maxConcurrentAgents", "个", "所有项目"],
    ["maxConcurrentHostAgents", "个", "不改变远端机器上限"],
    ["info.maxConcurrent", "个", "与 Agent 名额分开计算"],
    ["info.maxQueuedPerDot", "个", "含待审批、排队和运行中任务"],
  ] as const) {
    for (const restoreOf of [null, "original"]) {
      const card = render({ field, before: 15, restoreOf });
      expect(card).toContain("15 " + unit + " → 30 " + unit);
      expect(card).toContain(impact);
      expect(card).toContain('type="password"');
      if (restoreOf) expect(card).toContain("恢复自 original");
    }
    expect(render({ field, before: 15, status: "saved" })).not.toContain('type="password"');
  }
});
