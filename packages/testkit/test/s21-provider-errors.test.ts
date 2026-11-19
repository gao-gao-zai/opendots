// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 21（9.4）：模型供应商返回临时错误：退避重试后成功；返回"上下文超长"或请求前估算超过九成五：紧急压缩后重试（3.7、3.8、m3-spec 7.9、10.2）。
import { afterEach, expect, test } from "vitest";
import { FauxDotModel, ManualClock, Scenario, allText, fauxAssistantMessage, textOf } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const transient = (msg: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage: msg });

/**
 * 用默认的退避间隔（2、8、30 秒）起场景：Dot 的定时器单独包一层，记下每次退避睡多久，
 * 测试按"等到下一次退避"推进，不轮询。
 * 注意：退避期间 DotRuntime 在睡，settle() 会一直等它，所以退避期间只能直接推进时钟。
 */
async function withRealBackoff(): Promise<{ sc: Scenario; clock: ManualClock; nextSleep: () => Promise<number>; sleeps: number[] }> {
  const model = new FauxDotModel();
  const clock = new ManualClock();
  const sleeps: number[] = [];
  const waiters: ((ms: number) => void)[] = [];
  const queued: number[] = [];
  const timers = {
    setTimeout: (fn: () => void, ms: number) => {
      sleeps.push(ms);
      const w = waiters.shift();
      if (w) w(ms);
      else queued.push(ms);
      return clock.setTimeout(fn, ms);
    },
    clearTimeout: (h: unknown) => clock.clearTimeout(h),
  };
  const sc = await Scenario.create({ model, clock, app: { dot: { resolveModel: model.resolveModel, streamSimple: model.streamSimple, timers } } });
  const nextSleep = () => (queued.length > 0 ? Promise.resolve(queued.shift()!) : new Promise<number>((r) => waiters.push(r)));
  return { sc, clock, nextSleep, sleeps };
}

/** 让出几次事件循环（只用来确认"什么都不该发生"，不是等条件）。 */
async function yieldLoop(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
}

test("场景 21：供应商临时错误，按 2 秒、8 秒退避重试，第三次成功；同一轮，出错的消息不进上下文", async () => {
  const { sc, clock, nextSleep } = await withRealBackoff();
  s = sc;
  sc.model.script(transient("503 Service Unavailable: overloaded"), transient("429 Too Many Requests: rate limit"), fauxAssistantMessage("收到，重试成功"));
  await sc.tell("你好");

  // 第一次失败：退避 2 秒。
  expect(await nextSleep()).toBe(2000);
  expect(sc.model.requests).toHaveLength(1);
  clock.advance(1999);
  await yieldLoop();
  expect(sc.model.requests).toHaveLength(1);
  clock.advance(1);
  // 第二次失败：退避 8 秒。
  expect(await nextSleep()).toBe(8000);
  expect(sc.model.requests).toHaveLength(2);
  clock.advance(7999);
  await yieldLoop();
  expect(sc.model.requests).toHaveLength(2);
  clock.advance(1);
  await sc.until("Dot 回到 idle", () => sc.get("dots", sc.dotId).status === "idle" && sc.model.requests.length === 3);

  const dot = sc.get("dots", sc.dotId);
  expect(dot.errorMessage).toBeNull();
  // 重试时出错的那条 assistant 消息不在上下文里（3.2、D-163）。
  const third = sc.model.requests[2]!;
  expect(third.messages.filter((m) => (m as { role: string }).role === "assistant")).toHaveLength(0);
  expect(allText(third)).toContain("你好");
  // 落库的消息：出错的两条标为不进入上下文，成功的那条正常。
  const msgs = sc.find("dotMessages", { sessionId: dot.currentSessionId }).sort((a, b) => a.ordinal - b.ordinal);
  expect(msgs.map((m) => [m.role, m.excluded])).toEqual([
    ["user", false],
    ["assistant", true],
    ["assistant", true],
    ["assistant", false],
  ]);
  expect(textOf(msgs[3]!.message)).toBe("收到，重试成功");
  // 只有一轮，没有出错；没有通知你。
  const turns = sc.find("dotTurns", { dotId: sc.dotId });
  expect(turns).toHaveLength(1);
  expect(turns[0]!.errorKind).toBeNull();
  expect(turns[0]!.modelRequests).toBe(3);
  expect(sc.find("notifications", { kind: "dot_error" })).toHaveLength(0);
  expect(sc.deliveries({ kind: "user_message" })[0]!.status).toBe("delivered");
});

test("场景 21：重试 3 次（2、8、30 秒）仍然失败：Dot 进入 error 并通知你；点重试后接着跑", async () => {
  const { sc, clock, nextSleep, sleeps } = await withRealBackoff();
  s = sc;
  sc.model.script(transient("503 overloaded"), transient("503 overloaded"), transient("503 overloaded"), transient("503 overloaded"));
  await sc.tell("你好");
  for (const ms of [2000, 8000, 30000]) {
    expect(await nextSleep()).toBe(ms);
    clock.advance(ms);
  }
  await sc.until("Dot 进入 error", () => sc.get("dots", sc.dotId).status === "error");
  expect(sleeps).toEqual([2000, 8000, 30000]);
  expect(sc.model.requests).toHaveLength(4);
  const turn = sc.one("dotTurns", { dotId: sc.dotId });
  expect(turn.errorKind).toBe("retry_exhausted");
  expect(sc.get("dots", sc.dotId).errorMessage).toContain("overloaded");
  expect(sc.find("notifications", { dotId: sc.dotId, kind: "dot_error" })).toHaveLength(1);

  // error 期间投递留在数据库里。
  await sc.tell("还在吗");
  await sc.settle();
  expect(sc.model.requests).toHaveLength(4);
  expect(sc.deliveries({ kind: "user_message" })[1]!.status).toBe("pending");

  // 你点重试：回到 idle，接着跑，新投递也送进去。
  sc.model.script(fauxAssistantMessage("好了"));
  await sc.run("user", { type: "dot.retry", payload: { dotId: sc.dotId } });
  await sc.until("Dot 回到 idle", () => sc.get("dots", sc.dotId).status === "idle");
  expect(sc.model.requests).toHaveLength(5);
  const fifth = allText(sc.model.requests[4]!);
  expect(fifth).toContain("你好");
  expect(fifth).toContain("还在吗");
  expect(sc.deliveries({ kind: "user_message" }).every((d) => d.status === "delivered")).toBe(true);
});

test("场景 21：额度、计费类错误不重试，直接进入 error（3.7）", async () => {
  const { sc, sleeps } = await withRealBackoff();
  s = sc;
  sc.model.script(transient("429 insufficient_quota: You exceeded your current quota, please check your plan and billing details."));
  await sc.tell("你好");
  await sc.until("Dot 进入 error", () => sc.get("dots", sc.dotId).status === "error");
  expect(sleeps).toEqual([]);
  expect(sc.model.requests).toHaveLength(1);
  expect(sc.find("notifications", { dotId: sc.dotId, kind: "dot_error" })).toHaveLength(1);
});

/** 摘要请求的回复（结构照 pi 的格式，内容随便）。摘要请求只取 onSummary 的脚本（testkit 的假模型按请求种类分队列）。 */
const SUMMARY = "## Goal\n和你打招呼、收下你发的长文本\n\n## Progress\n### Done\n- [x] 回答了第一句";

/** 用小窗口起场景：窗口 40000，reserveTokens 调小到 1000，压缩预算为正（m3-spec 7.9、10.2）。 */
async function smallWindow(): Promise<Scenario> {
  const sc = await Scenario.create();
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, model: { provider: "faux", modelId: "faux-1", contextWindow: 40_000 } } });
  await sc.run("user", { type: "settings.update", payload: { patch: { compaction: { reserveTokens: 1000, userMessagesMaxChars: 200 } } } });
  await sc.settle();
  return sc;
}

test("场景 21：供应商返回\"上下文超长\"：不重试、不进 context_full，紧急压缩后在新会话上重试成功（m3-spec 7.9）", async () => {
  const { sc, sleeps } = await withRealBackoff();
  s = sc;
  sc.model.script(fauxAssistantMessage("在的"), transient("prompt is too long: 213462 tokens > 200000 maximum"), fauxAssistantMessage("你好呀"));
  sc.model.onSummary(fauxAssistantMessage(SUMMARY));
  await sc.tell("在吗");
  await sc.until("第一轮做完", () => sc.model.requests.length === 1 && sc.get("dots", sc.dotId).status === "idle");
  const oldSession = sc.get("dots", sc.dotId).currentSessionId;
  await sc.tell("你好");
  await sc.until("新会话里回答了", () => sc.model.requests.length === 4 && sc.get("dots", sc.dotId).currentSessionId !== oldSession);
  await sc.settle();

  // 不退避重试；出错的那一轮记 context_overflow，不进 context_full、不通知你
  expect(sleeps).toEqual([]);
  const dot = sc.get("dots", sc.dotId);
  expect(dot).toMatchObject({ status: "idle", compacting: false, errorMessage: null });
  const turns = sc.find("dotTurns", { sessionId: oldSession }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  expect(turns.map((t) => [t.purpose, t.errorKind])).toEqual([
    ["batch", null],
    ["batch", "context_overflow"],
    ["compaction_summary", null],
  ]);
  expect(sc.find("notifications", { dotId: sc.dotId, kind: "context_full" })).toHaveLength(0);
  expect(sc.one("dotCompactions", { dotId: sc.dotId })).toMatchObject({
    trigger: "emergency",
    resume: true,
    status: "completed",
    memoryFlush: "skipped",
    method: "serialized",
    newSessionId: dot.currentSessionId,
  });

  // 新会话的那次请求：带着摘要和触发它的那一批，接着做
  const retried = allText(sc.model.requests[3]!);
  expect(retried).toContain("和你打招呼");
  expect(retried).toContain("你好");
  const live = sc.find("dotMessages", { sessionId: dot.currentSessionId }).sort((a, b) => a.ordinal - b.ordinal);
  expect(textOf(live.at(-1)!.message)).toBe("你好呀");
  // 投递不丢：两条都送达了
  expect(sc.deliveries({ kind: "user_message" }).map((d) => d.status)).toEqual(["delivered", "delivered"]);
});

test("场景 21：请求前估算超过实际上限的九成五：不发请求，紧急压缩，新会话上重试成功（3.8 第 2 条、m3-spec 7.9）", async () => {
  s = await smallWindow();
  const sc = s;
  sc.model.script(fauxAssistantMessage("收到第一段"), fauxAssistantMessage("收到第二段"));
  sc.model.onSummary(fauxAssistantMessage(SUMMARY));
  // 第一段约 23000 token（估算按约 3 个字符一个 token），加上开头内容约 11000 token：放得下（S 块起开头内容变长，原来的 8 万字符超了一点）
  await sc.tell(`第一段：${"a".repeat(70_000)}`);
  await sc.until("第一轮做完", () => sc.model.requests.length === 1 && sc.get("dots", sc.dotId).status === "idle");
  const oldSession = sc.get("dots", sc.dotId).currentSessionId;
  // 第二段约 20000 token：加上前面的（上一轮上报的用量）超过 40000 的九成五，这一批的请求不发；新会话（摘要接上）里放得下
  await sc.tell(`第二段：${"b".repeat(60_000)}`);
  await sc.until("新会话里回答了", () => sc.model.requests.length === 3 && sc.get("dots", sc.dotId).currentSessionId !== oldSession);
  await sc.settle();

  // 第二次请求是摘要请求（摘的是第一段），不是那一批的请求
  const summaryRequest = allText(sc.model.requests[1]!);
  expect(summaryRequest).toContain("a".repeat(1000));
  expect(summaryRequest).not.toContain("b".repeat(1000));
  const old = sc.find("dotTurns", { sessionId: oldSession }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  expect(old.map((t) => [t.purpose, t.errorKind, t.modelRequests])).toEqual([
    ["batch", null, 1],
    ["batch", "context_overflow", 0],
    ["compaction_summary", null, 1],
  ]);
  const dot = sc.get("dots", sc.dotId);
  expect(dot).toMatchObject({ status: "idle", compacting: false });
  expect(sc.one("dotCompactions", { dotId: sc.dotId })).toMatchObject({ trigger: "emergency", status: "completed", method: "serialized" });
  expect(sc.find("notifications", { dotId: sc.dotId, kind: "context_full" })).toHaveLength(0);
  // 新会话上那一批重新发出：带着第二段，不带第一段的原文
  const retried = allText(sc.model.requests[2]!);
  expect(retried).toContain("b".repeat(1000));
  expect(retried).not.toContain("a".repeat(1000));
  expect(sc.deliveries({ kind: "user_message" }).map((d) => d.status)).toEqual(["delivered", "delivered"]);
});

test("场景 21：紧急压缩后仍然超长才进 context_full 并通知你；投递留着，新开会话后恢复", async () => {
  s = await smallWindow();
  const sc = s;
  sc.model.script(fauxAssistantMessage("在的"));
  sc.model.onSummary(fauxAssistantMessage(SUMMARY));
  await sc.tell("在吗");
  await sc.until("第一轮做完", () => sc.model.requests.length === 1 && sc.get("dots", sc.dotId).status === "idle");
  const oldSession = sc.get("dots", sc.dotId).currentSessionId;
  // 这一批本身约 50000 token，比窗口还大：压缩后新会话的第一次请求前仍然超过
  await sc.tell(`长文本：${"x".repeat(200_000)}`);
  await sc.until("Dot 进入 context_full", () => sc.get("dots", sc.dotId).status === "context_full");
  await sc.settle();

  // 只发了摘要请求，那一批的请求一次都没发
  expect(sc.model.requests).toHaveLength(2);
  expect(allText(sc.model.requests[1]!)).not.toContain("x".repeat(200_000));
  expect(sc.one("dotCompactions", { dotId: sc.dotId })).toMatchObject({ trigger: "emergency", status: "completed" });
  const compacted = sc.get("dots", sc.dotId).currentSessionId;
  expect(compacted).not.toBe(oldSession);
  expect(sc.find("dotTurns", { sessionId: compacted }).map((t) => t.errorKind)).toEqual(["context_overflow"]);
  expect(sc.find("notifications", { dotId: sc.dotId, kind: "context_full" })).toHaveLength(1);
  // 不能点重试（只有 error 能重试）。
  expect((await sc.try("user", { type: "dot.retry", payload: { dotId: sc.dotId } })).status).toBe("rejected");

  // context_full 期间投递留在数据库里。
  await sc.tell("还在吗");
  await sc.settle();
  expect(sc.model.requests).toHaveLength(2);
  expect(sc.deliveries({ kind: "user_message" })[2]!.status).toBe("pending");

  // 你点新开会话：Dot 回到 idle，没送达的投递进新会话的第一批。
  sc.model.script(fauxAssistantMessage("新会话里收到了"));
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
  await sc.until("新会话里回答了", () => sc.model.requests.length === 3 && sc.get("dots", sc.dotId).status === "idle");
  const dot = sc.get("dots", sc.dotId);
  expect(dot.currentSessionId).not.toBe(compacted);
  const third = allText(sc.model.requests[2]!);
  expect(third).toContain("还在吗");
  expect(third).not.toContain("xxxxxxxx");
  const later = sc.deliveries({ kind: "user_message" })[2]!;
  expect(later.status).toBe("delivered");
  expect(later.sessionId).toBe(dot.currentSessionId);
});
