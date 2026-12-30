// SPDX-License-Identifier: GPL-3.0-or-later
import type { ConfigOperation } from "@opendots/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { hrefFor, parseHash } from "../../lib/router.ts";
import { ChangeCard } from "./ConfigChanges.tsx";

const op: ConfigOperation = {
  id: "op", workOrderId: "task", dotId: "dot", revision: 1, field: "patrolIntervalMin",
  before: null, after: 30, effectiveBefore: 15, effectiveAfter: 30, digest: "a".repeat(64),
  expires: Date.now() + 60000, verified: false, restoreOf: null, status: "pending",
};
const render = (part: Partial<ConfigOperation> = {}) => renderToStaticMarkup(
  <ChangeCard name="开发" item={{ ...op, ...part }} busy={false} canRestore={false} send={async () => {}} />,
);
it("旧代改链接回到原任务对话或常规记录，确认卡区分继承、全局风险和失效", () => {
  const legacy = parseHash("#/settings/config-changes/task%2Fone");
  expect(legacy).toEqual({ page: "workOrders", workOrderId: "task/one", filter: {}, showConfig: true });
  expect(parseHash(hrefFor(legacy))).toEqual(legacy);
  expect(parseHash("#/settings/config-changes")).toEqual({ page: "settings", section: "general", itemId: "ai" });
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
    ["info.maxModelRequests", "次", "重试和模型自带搜索"],
    ["info.maxToolCalls", "次", "提交结果不计入"],
    ["info.maxPages", "页", "仍可联网搜索"],
    ["info.maxCharsRead", "字", "不改变允许读取的范围"],
    ["info.maxInputTokens", "token", "实际用量可能超过上限"],
    ["info.resultMaxChars", "字", "投递给 Dot"],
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

it("网页抓取零值正常显示，保存、采用限额和任务执行分开说明", () => {
  const item = { field: "info.maxPages", before: 20, after: 0, effectiveBefore: 20, effectiveAfter: 0 } as const;
  expect(render(item)).toContain("20 页 → 0 页");
  expect(render(item)).toContain("仅限制内置 fetch_url");
  expect(render(item)).toContain("MCP 工具自行抓取网页不受此限额约束");
  const saved = { ...item, status: "saved", verified: true } as const;
  expect(render({ ...saved, runtime: "waiting" })).toContain("等待新建联网搜集任务采用新限额");
  expect(render({ ...saved, runtime: "matched" })).toContain("已采用新限额，尚不能据此判断是否执行");
  expect(render({ ...saved, runtime: "mismatch" })).toContain("限额不一致");
});

it("C79 版本冲突的待办仅能重新预览，不能直接批准", () => {
  const card = render({ status: "conflict", canRepreview: true });
  expect(card).toContain("重新预览此项");
  expect(card).not.toContain("批准并应用");
  for (const status of ["conflict", "rejected", "expired", "saved"] as const)
    expect(render({ status })).not.toContain("重新预览此项");
});
