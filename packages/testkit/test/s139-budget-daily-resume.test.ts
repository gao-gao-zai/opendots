// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 138、139 的 Dot 部分（m5-spec 6.3～6.6、12.4；不变量 16、18）：Dot 日上限按它自己的花费算（这里只有它自己的模型花钱）；
// 到 80% 巡检通知你、给 Dot 投一条 held 的 budget_notice（各一次）；到上限时有新消息要处理 → 暂停（daily_cost，记下周期）、
// 通知一次，消息不丢；"今天放行"后照常处理；第二天巡检 budget_period 自动恢复并通知，留着的消息送进去；你手动暂停的 Dot 不恢复。
// Agent 那一半（打断有计量的 Agent、新派排队 cost_cap、订阅的不受影响、并发越过上限）在 core/test/m5-c-cost.test.ts。
// 日期边界按进程的本地时区（第 6.3 节），场景按本地的明天零点推进，不依赖机器的时区。
import { afterEach, expect, test, vi } from "vitest";
import { FauxDotModel, Scenario, fauxAssistantMessage, withUsage } from "../src/index.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;
/** 每百万输入 token 2 美元：10 万 token 一次 0.2 美元。 */
const PRICE = { input: 2, output: 0 };
const STEP = () => withUsage(fauxAssistantMessage("好的。"), { input: 100_000, output: 0 });

function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function nextLocalMidnight(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

const spent = (sc: Scenario, dotId: string) => sc.find("dotTurns", { dotId }).reduce((a, t) => a + (t.costUsd ?? 0), 0);

async function talk(sc: Scenario, dotId: string, text: string) {
  sc.model.for(dotId).script(STEP());
  await sc.tell(text, { dotId });
  await sc.settle();
}

test("场景 138、139：80% 提醒一次；到上限有新消息时暂停、通知一次、消息不丢；今天放行后照常；第二天自动恢复，你手动暂停的不恢复", async () => {
  s = await Scenario.create({
    model: new FauxDotModel({ cost: PRICE }),
    dots: [
      { key: "p", name: "小点", charter: "帮你管项目" },
      { key: "q", name: "小线", charter: "帮你查资料" },
    ],
  });
  const sc = s;
  const p = sc.dots.p!;
  const q = sc.dots.q!;
  await sc.run("user", { type: "dot.update", payload: { dotId: p, budget: { daily: { kind: "usd", usd: 0.5 } } } });
  await sc.run("user", { type: "dot.update", payload: { dotId: q, budget: { daily: { kind: "usd", usd: 0.5 } } } });
  const today = localDate(sc.clock!.peekMs());

  // 0.2、0.4（正好 80%）：巡检提醒一次，Dot 收到一条 held 的提醒。
  await talk(sc, p, "第一句");
  await sc.advanceBy(MIN);
  expect(sc.find("notifications", { kind: "budget_warning" })).toHaveLength(0);
  await talk(sc, p, "第二句");
  expect(spent(sc, p)).toBeCloseTo(0.4, 10);
  await sc.advanceBy(MIN);
  const warn = sc.find("notifications", { kind: "budget_warning" });
  expect(warn).toHaveLength(1);
  expect(warn[0]!.dotId).toBe(p);
  const notice = sc.deliveries({ dotId: p, kind: "budget_notice" });
  expect(notice).toHaveLength(1);
  expect(notice[0]!.status).toBe("held");
  // 巡检再查几次：不重复提醒。
  await sc.advanceBy(3 * MIN);
  expect(sc.find("notifications", { kind: "budget_warning" })).toHaveLength(1);

  // 第三句：0.6，过了上限。这一轮本身做完，不中途停。
  await talk(sc, p, "第三句");
  expect(spent(sc, p)).toBeCloseTo(0.6, 10);
  // 再来一条消息：要处理的东西被上限挡着 → 暂停、通知一次；消息留着。
  await sc.tell("第四句", { dotId: p });
  await sc.advanceBy(MIN);
  expect(sc.get("dots", p)).toMatchObject({ status: "paused", pauseReason: "daily_cost", pausedPeriod: today });
  const reached = sc.find("notifications", { kind: "budget_reached" });
  expect(reached).toHaveLength(1);
  expect(reached[0]).toMatchObject({ dotId: p });
  // 第四句收进了对话，发请求前查到上限就暂停（没有调模型）。
  const asked = sc.model.for(p).payloads.length;
  expect(asked).toBe(3);
  // 旧的失控保护通知不再发（第 6.5 节换成 budget_reached）。
  expect(sc.find("notifications", { kind: "dot_auto_paused", dotId: p })).toHaveLength(0);
  await sc.advanceBy(3 * MIN);
  expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(1);

  // 你"今天放行"：恢复，留着的消息送进去，今天不再因日上限暂停。
  sc.model.for(p).script(STEP(), STEP());
  await sc.run("user", { type: "dot.resume", payload: { dotId: p, overCap: "daily" } });
  await sc.settle();
  expect(sc.model.for(p).payloads.length).toBe(asked + 1);
  expect(JSON.stringify(sc.model.for(p).payloads.at(-1)!.context.messages)).toContain("第四句");
  expect(sc.get("dots", p).capOverride).toMatchObject({ daily: today });
  await sc.tell("第五句", { dotId: p });
  await sc.advanceBy(MIN);
  expect(sc.get("dots", p).status).toBe("idle");

  // 小线：今天也花到上限后暂停；之后你又手动暂停它。
  await talk(sc, q, "一");
  await talk(sc, q, "二");
  await talk(sc, q, "三");
  await sc.tell("四", { dotId: q });
  await sc.advanceBy(MIN);
  expect(sc.get("dots", q)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });

  // 你手动暂停小线（原因换成 user）。
  await sc.run("user", { type: "dot.resume", payload: { dotId: q, overCap: "daily" } });
  await sc.settle();
  await sc.run("user", { type: "dot.pause", payload: { dotId: q } });
  expect(sc.get("dots", q)).toMatchObject({ status: "paused", pauseReason: "user" });

  // 推到本地的明天零点之后：巡检 budget_period 翻周期。
  const midnight = nextLocalMidnight(sc.clock!.peekMs());
  await sc.advanceBy(midnight - sc.clock!.peekMs() - 2 * MIN, 10 * MIN);
  expect(sc.find("notifications", { kind: "budget_resumed" })).toHaveLength(0);
  await sc.advanceBy(4 * MIN);
  // 小点没在暂停（放行了），不用恢复；放行过期清掉。
  expect(sc.get("dots", p).status).toBe("idle");
  expect(sc.get("dots", p).capOverride?.daily ?? null).toBeNull();
  // 你手动暂停的小线不恢复。
  expect(sc.get("dots", q)).toMatchObject({ status: "paused", pauseReason: "user" });
  expect(sc.find("notifications", { kind: "budget_resumed" })).toHaveLength(0);
});

test("场景 139：因日上限暂停的 Dot 第二天自动恢复：通知一次，留着的消息送进去；关了自动恢复的不恢复", async () => {
  s = await Scenario.create({ model: new FauxDotModel({ cost: PRICE }) });
  const sc = s;
  const p = sc.dotId;
  await sc.run("user", { type: "dot.update", payload: { dotId: p, budget: { daily: { kind: "usd", usd: 0.3 } } } });
  await talk(sc, p, "一");
  await talk(sc, p, "二");
  await sc.tell("三", { dotId: p });
  await sc.advanceBy(MIN);
  expect(sc.get("dots", p)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  // 这一轮把消息收进了对话，发请求前查到上限就暂停（没有调模型）：消息在对话里，恢复后接着处理。
  const asked = sc.model.for(p).payloads.length;
  expect(asked).toBe(2);

  const midnight = nextLocalMidnight(sc.clock!.peekMs());
  await sc.advanceBy(midnight - sc.clock!.peekMs() - 2 * MIN, 10 * MIN);
  expect(sc.get("dots", p).status).toBe("paused");
  sc.model.for(p).script(STEP());
  await sc.advanceBy(4 * MIN);
  expect(sc.get("dots", p).status).toBe("idle");
  expect(sc.get("dots", p).pauseReason ?? null).toBeNull();
  const resumed = sc.find("notifications", { kind: "budget_resumed" });
  expect(resumed).toHaveLength(1);
  expect(resumed[0]!.dotId).toBe(p);
  expect(sc.model.for(p).payloads.length).toBe(asked + 1);
  expect(JSON.stringify(sc.model.for(p).payloads.at(-1)!.context.messages)).toContain("三");
  // 巡检再查：不重复通知。
  await sc.advanceBy(3 * MIN);
  expect(sc.find("notifications", { kind: "budget_resumed" })).toHaveLength(1);
});

test("场景 139：关了自动恢复（budget.autoResume=false）：第二天不恢复，等你恢复", async () => {
  s = await Scenario.create({ model: new FauxDotModel({ cost: PRICE }) });
  const sc = s;
  const p = sc.dotId;
  await sc.run("user", { type: "settings.update", payload: { patch: { budget: { autoResume: false } } } });
  await sc.run("user", { type: "dot.update", payload: { dotId: p, budget: { daily: { kind: "usd", usd: 0.3 } } } });
  await talk(sc, p, "一");
  await talk(sc, p, "二");
  await sc.tell("三", { dotId: p });
  await sc.advanceBy(MIN);
  expect(sc.get("dots", p)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  const midnight = nextLocalMidnight(sc.clock!.peekMs());
  await sc.advanceBy(midnight - sc.clock!.peekMs() + 5 * MIN, 5 * MIN);
  expect(sc.get("dots", p)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  expect(sc.find("notifications", { kind: "budget_resumed" })).toHaveLength(0);
  // 你恢复：新的一天花费从零算，不用放行。
  sc.model.for(p).script(STEP());
  await sc.run("user", { type: "dot.resume", payload: { dotId: p } });
  await sc.settle();
  expect(sc.get("dots", p).status).toBe("idle");
});
