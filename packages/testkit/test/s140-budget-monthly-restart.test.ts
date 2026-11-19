// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 140 的 Dot 部分（m5-spec 6.3～6.6、12.4；不变量 18）：月上限到了暂停（monthly_cost，周期记到月）；平台停机跨过月初，
// 重启后巡检 budget_period 翻周期、自动恢复并通知你，留着的消息接着处理。平台总上限和不属于任何 Dot 的 Agent 在 core/test/m5-c-cost.test.ts。
import { afterEach, expect, test, vi } from "vitest";
import { FauxDotModel, Scenario, fauxAssistantMessage, withUsage } from "../src/index.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;
const STEP = () => withUsage(fauxAssistantMessage("好的。"), { input: 100_000, output: 0 });

function localMonth(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function nextLocalMonthStart(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
}

async function talk(sc: Scenario, dotId: string, text: string) {
  sc.model.for(dotId).script(STEP());
  await sc.tell(text, { dotId });
  await sc.settle();
}

test("场景 140：月上限到了暂停（monthly_cost）；停机跨过月初，重启后自动恢复、通知一次、留着的消息接着处理", async () => {
  s = await Scenario.create({ model: new FauxDotModel({ cost: { input: 2, output: 0 } }) });
  let sc = s;
  const p = sc.dotId;
  // 日上限不设（inherit 且全局没设），月上限 0.3。
  await sc.run("user", { type: "dot.update", payload: { dotId: p, budget: { monthly: { kind: "usd", usd: 0.3 } } } });
  const month = localMonth(sc.clock!.peekMs());
  await talk(sc, p, "一");
  await talk(sc, p, "二");
  await sc.tell("三", { dotId: p });
  await sc.advanceBy(MIN);
  expect(sc.get("dots", p)).toMatchObject({ status: "paused", pauseReason: "monthly_cost", pausedPeriod: month });
  expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(1);
  const asked = sc.model.for(p).payloads.length;

  // 第二天：月上限还在，不恢复。
  await sc.advanceBy(24 * 60 * MIN, 30 * MIN);
  expect(sc.get("dots", p)).toMatchObject({ status: "paused", pauseReason: "monthly_cost" });
  expect(sc.find("notifications", { kind: "budget_resumed" })).toHaveLength(0);

  // 平台停到下个月 1 日之后再起来。
  const start = nextLocalMonthStart(sc.clock!.peekMs());
  s = await sc.restart({ beforeStart: () => sc.clock!.advance(start - sc.clock!.peekMs() + 10 * MIN) });
  sc = s;
  sc.model.for(p).script(STEP());
  await sc.advanceBy(2 * MIN);
  expect(sc.get("dots", p).status).toBe("idle");
  const resumed = sc.find("notifications", { kind: "budget_resumed" });
  expect(resumed).toHaveLength(1);
  expect(resumed[0]!.dotId).toBe(p);
  // 留着的"三"接着处理。
  expect(sc.model.for(p).payloads.length).toBe(asked + 1);
  expect(JSON.stringify(sc.model.for(p).payloads.at(-1)!.context.messages)).toContain("三");
  // 再重启一次：不重复通知。
  s = await sc.restart();
  sc = s;
  await sc.advanceBy(2 * MIN);
  expect(sc.find("notifications", { kind: "budget_resumed" })).toHaveLength(1);
});
