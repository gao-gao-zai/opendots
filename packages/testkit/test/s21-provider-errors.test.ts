// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 21（9.4）：模型供应商返回临时错误：退避重试后成功；返回"上下文超长"：Dot 进入 context_full（3.7、3.8）。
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

test("场景 21：供应商返回\"上下文超长\"：不重试，Dot 进入 context_full 并通知你；新开会话后投递送进新会话", async () => {
  const { sc, sleeps } = await withRealBackoff();
  s = sc;
  sc.model.script(transient("prompt is too long: 213462 tokens > 200000 maximum"));
  await sc.tell("你好");
  await sc.until("Dot 进入 context_full", () => sc.get("dots", sc.dotId).status === "context_full");
  expect(sleeps).toEqual([]);
  expect(sc.model.requests).toHaveLength(1);
  expect(sc.one("dotTurns", { dotId: sc.dotId }).errorKind).toBe("context_overflow");
  expect(sc.find("notifications", { dotId: sc.dotId, kind: "context_full" })).toHaveLength(1);
  // 不能点重试（只有 error 能重试）。
  expect((await sc.try("user", { type: "dot.retry", payload: { dotId: sc.dotId } })).status).toBe("rejected");

  // context_full 期间投递留在数据库里。
  await sc.tell("还在吗");
  await sc.settle();
  expect(sc.model.requests).toHaveLength(1);
  const oldSession = sc.get("dots", sc.dotId).currentSessionId;

  // 你点新开会话：Dot 回到 idle，没送达的投递进新会话的第一批。
  sc.model.script(fauxAssistantMessage("新会话里收到了"));
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
  await sc.until("新会话里回答了", () => sc.model.requests.length === 2 && sc.get("dots", sc.dotId).status === "idle");
  const dot = sc.get("dots", sc.dotId);
  expect(dot.currentSessionId).not.toBe(oldSession);
  const second = allText(sc.model.requests[1]!);
  expect(second).toContain("还在吗");
  expect(second).not.toContain("你好");
  const later = sc.deliveries({ kind: "user_message" })[1]!;
  expect(later.status).toBe("delivered");
  expect(later.sessionId).toBe(dot.currentSessionId);
});

test("场景 21：请求前估算超过实际上限的九成五：不发请求，Dot 进入 context_full（3.8 第 2 条）", async () => {
  s = await Scenario.create();
  const sc = s;
  // 窗口设得很小：系统提示词和工具集本身就超过九成五。
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, model: { provider: "faux", modelId: "faux-1", contextWindow: 2000 } } });
  await sc.settle();
  await sc.tell("你好");
  await sc.until("Dot 进入 context_full", () => sc.get("dots", sc.dotId).status === "context_full");
  expect(sc.model.requests).toHaveLength(0);
  expect(sc.one("dotTurns", { dotId: sc.dotId }).errorKind).toBe("context_overflow");
  expect(sc.find("notifications", { dotId: sc.dotId, kind: "context_full" })).toHaveLength(1);
});
