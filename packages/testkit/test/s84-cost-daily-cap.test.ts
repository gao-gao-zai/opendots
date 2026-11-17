// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 84（m3-spec 10.2；7.7、7.11、7.14）：压缩的花费和日花费上限。
// - 存记忆那一轮和摘要（含失败的摘要请求）的花费记在旧会话的轮次上，purpose 分别是 memory_flush、compaction_summary，
//   汇总到 DotCompaction.costUsd / turnIds。
// - 开始前今天的花费已经到了日上限：不开始自动压缩（阈值、紧急都一样），Dot 暂停（daily_cost）并通知你。
// - 压缩开始后花费越过日上限、或者存记忆那一轮之前这一批已经用满了每批的请求次数：压缩照样做完，Dot 不被自动暂停。
// 价格：输入每百万 token 10 美元、输出 20 美元（缓存读写按输入价）；每次请求的用量由脚本给（withUsage），花费是确定的数。
import { afterEach, expect, test } from "vitest";
import { compactionsOf, patchSettings, receiptsOf, replyAt, setTrigger } from "../src/compaction-f2b.ts";
import { FauxDotModel, Scenario, fauxAssistantMessage, fauxContextOverflow, fauxSummary, fauxSummaryCallsTool, fauxToolCall, withUsage } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const TRIGGER = 40_000;
/** 每百万 token 的价格。 */
const PRICE = { input: 10, output: 20 };
const usd = (input: number, output: number) => (input * PRICE.input + output * PRICE.output) / 1_000_000;

async function pricedScenario(): Promise<Scenario> {
  const sc = await Scenario.create({ model: new FauxDotModel({ cost: PRICE }) });
  await setTrigger(sc, TRIGGER);
  return sc;
}

const memoryCreate = () =>
  fauxAssistantMessage(
    fauxToolCall("memory_create", { type: "fact", title: "部署用 staging", description: "部署环境", body: "部署到 staging。", origin: "user", reason: "压缩前存" }),
    { stopReason: "toolUse" },
  );

test("场景 84：存记忆那一轮和摘要的花费记在旧会话的轮次上、purpose 正确，失败的摘要请求也算钱，汇总到 DotCompaction", async () => {
  s = await pricedScenario();
  const sc = s;
  const dot = sc.dotId;
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  const old = sc.get("dots", dot).currentSessionId!;

  faux.script(replyAt("记下了", TRIGGER));
  faux.onFlush(withUsage(memoryCreate(), { input: 5000, output: 100 }), withUsage(fauxAssistantMessage("存好了"), { input: 6000, output: 100 }));
  // 第一次摘要请求调了工具（失败，钱照样花了），第二次成功
  faux.onSummary(withUsage(fauxSummaryCallsTool(), { input: 7000, output: 1000 }), withUsage(fauxSummary(), { input: 8000, output: 500 }));
  await sc.tell("帮我记一下部署");
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ status: "completed", memoryFlush: "done", method: "in_prefix" });

  const turns = sc.find("dotTurns", { sessionId: old }).sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  // 两轮正常处理投递、一轮存记忆、一轮摘要，都在旧会话上
  expect(turns.map((t) => t.purpose)).toEqual(["batch", "batch", "memory_flush", "compaction_summary"]);
  const [b1, b2, flush, summary] = turns;
  expect(b1!.costUsd).toBeCloseTo(usd(3000, 0), 10);
  expect(b2!.costUsd).toBeCloseTo(usd(TRIGGER, 0), 10);
  expect(flush).toMatchObject({ modelRequests: 2, inputTokens: 11_000, outputTokens: 200, errorKind: null });
  expect(flush!.costUsd).toBeCloseTo(usd(11_000, 200), 10);
  expect(summary).toMatchObject({ modelRequests: 2, inputTokens: 15_000, outputTokens: 1500, errorKind: null });
  expect(summary!.costUsd).toBeCloseTo(usd(15_000, 1500), 10);
  // 汇总：只算这次压缩的两轮，不算之前处理投递的
  expect([...c!.turnIds].sort()).toEqual([flush!.id, summary!.id].sort());
  expect(c!.costUsd).toBeCloseTo(usd(26_000, 1700), 10);
  // 新会话上没有压缩的轮次
  expect(sc.find("dotTurns", { sessionId: c!.newSessionId! })).toHaveLength(0);
});

test("场景 84：开始前今天的花费已经到了日上限：不开始自动压缩，Dot 暂停（daily_cost）并通知你", async () => {
  s = await pricedScenario();
  const sc = s;
  const dot = sc.dotId;
  // 日上限 0.4 美元：第一轮 0.03，第二轮 0.4，第二轮结束时（要自动压缩时）已经过了上限
  await patchSettings(sc, { runaway: { dailyCostUsd: 0.4 } });
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  const old = sc.get("dots", dot).currentSessionId!;
  faux.script(replyAt("记下了", TRIGGER));
  await sc.tell("帮我记一下");
  await sc.settle();

  expect(compactionsOf(sc, dot)).toHaveLength(0);
  expect(faux.payloadsOf("memory_flush")).toHaveLength(0);
  expect(faux.payloadsOf("summary_in_prefix")).toHaveLength(0);
  expect(sc.get("dots", dot)).toMatchObject({ status: "paused", pauseReason: "daily_cost", compacting: false, currentSessionId: old });
  const paused = sc.find("notifications", { dotId: dot, kind: "dot_auto_paused" });
  expect(paused.map((n) => n.body)).toEqual(["今天的花费达到上限（失控保护，3.7），没有开始压缩。检查对话后可以恢复。"]);
  // 暂停是 dot.compact 自己做的（发起压缩时查日上限），不是运行时另发的 dot.pause
  expect(receiptsOf(sc, "dot.compact").map((r) => r.status)).toEqual(["accepted"]);
  expect(receiptsOf(sc, "dot.pause")).toHaveLength(0);
});

test("场景 84：日上限到了时供应商报超长：紧急压缩同样不开始，Dot 暂停并通知你", async () => {
  s = await pricedScenario();
  const sc = s;
  const dot = sc.dotId;
  await patchSettings(sc, { runaway: { dailyCostUsd: 0.4 } });
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  // 这次请求发出时还没到上限（0.03）；供应商报超长，这次请求本身花了 0.4：要紧急压缩时已经过了上限
  faux.script(withUsage(fauxContextOverflow(), { input: TRIGGER, output: 0 }));
  await sc.tell("第二条");
  await sc.settle();

  expect(compactionsOf(sc, dot)).toHaveLength(0);
  expect(faux.payloadsOf("summary_serialized")).toHaveLength(0);
  expect(sc.get("dots", dot)).toMatchObject({ status: "paused", pauseReason: "daily_cost", compacting: false });
  const paused = sc.find("notifications", { dotId: dot, kind: "dot_auto_paused" });
  expect(paused.map((n) => n.body)).toEqual(["今天的花费达到上限（失控保护，3.7），没有开始压缩。检查对话后可以恢复。"]);
  expect(sc.find("notifications", { dotId: dot, kind: "context_full" })).toHaveLength(0);
});

test("场景 84：压缩开始后花费越过日上限：压缩照样做完，Dot 不被自动暂停；之后下一次正式请求前才按上限暂停", async () => {
  s = await pricedScenario();
  const sc = s;
  const dot = sc.dotId;
  await patchSettings(sc, { runaway: { dailyCostUsd: 0.5 } });
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  // 第二轮结束时 0.43，没到上限，开始压缩；存记忆那一轮第一次请求花 0.2，越过上限，第二次请求、摘要照发
  faux.script(replyAt("记下了", TRIGGER));
  faux.onFlush(withUsage(memoryCreate(), { input: 20_000, output: 0 }), withUsage(fauxAssistantMessage("存好了"), { input: 5000, output: 0 }));
  faux.onSummary(withUsage(fauxSummary(), { input: 5000, output: 0 }));
  await sc.tell("帮我记一下");
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ status: "completed", memoryFlush: "done" });
  expect(c!.costUsd).toBeCloseTo(usd(30_000, 0), 10);
  expect(faux.payloadsOf("memory_flush")).toHaveLength(2);
  expect(sc.find("memories", { dotId: dot })).toHaveLength(1);
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", pauseReason: null, compacting: false, currentSessionId: c!.newSessionId });
  expect(sc.find("notifications", { dotId: dot, kind: "dot_auto_paused" })).toHaveLength(0);

  // 上限是真的过了：下一条输入在发请求前按日花费暂停（压缩期间不查，之后照常）
  const before = faux.payloadsOf("batch").length;
  await sc.tell("还有一件事");
  await sc.settle();
  expect(faux.payloadsOf("batch")).toHaveLength(before);
  expect(sc.get("dots", dot)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
});

test("场景 84：存记忆那一轮之前这一批已经用满了每批的请求次数：存记忆、摘要照发，压缩做完，Dot 不被自动暂停", async () => {
  s = await pricedScenario();
  const sc = s;
  const dot = sc.dotId;
  await patchSettings(sc, { runaway: { modelRequestsPerBatch: 3 } });
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  // 这一批三次请求（两次调工具、最后一次回复到触发点），正好用满
  faux.script(
    fauxAssistantMessage(fauxToolCall("capabilities", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("agent_list", {}), { stopReason: "toolUse" }),
    replyAt("看完了", TRIGGER),
  );
  faux.onFlush(memoryCreate(), fauxAssistantMessage("存好了"));
  await sc.tell("看看能力和 Agent");
  await sc.settle();

  const old = compactionsOf(sc, dot)[0]?.sessionId;
  const batchTurn = sc.find("dotTurns", { sessionId: old!, purpose: "batch" }).find((t) => t.modelRequests === 3);
  expect(batchTurn).toMatchObject({ errorKind: null });
  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ status: "completed", memoryFlush: "done" });
  const flushTurn = sc.find("dotTurns", { sessionId: old!, purpose: "memory_flush" })[0]!;
  expect(flushTurn).toMatchObject({ modelRequests: 2, errorKind: null });
  expect(sc.find("memories", { dotId: dot })).toHaveLength(1);
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", pauseReason: null, currentSessionId: c!.newSessionId });
  expect(sc.find("notifications", { dotId: dot, kind: "dot_auto_paused" })).toHaveLength(0);
});
