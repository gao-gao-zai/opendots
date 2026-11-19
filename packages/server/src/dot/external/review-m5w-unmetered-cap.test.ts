// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（里程碑 5，A 块的外部大脑运行时 × C 块的花费上限）：不计量的外部大脑 Dot（Codex 的 ChatGPT 订阅，costSource unmetered）
// 不受日、月上限和平台总上限影响（m5-spec 2.15 的表"不生效"、6.5"平台总上限到了：所有有计量的 Dot 和 Agent 都按上表处理"）。
// core 的 budget_period、proxy/spend.ts 的 checkDots 都先看 dotMetered；外部大脑运行时的 capHit 没看。
import { describe, expect, test } from "vitest";
import { createCodexDot } from "../testing/core-host.ts";
import { FakeBrainDriver } from "../testing/fake-brain.ts";
import { ExternalDotRuntime } from "./runtime.ts";
import { endTurn, setup, startTurn } from "./review-a-harness.ts";

describe("review-m5w：不计量的外部大脑 Dot 和花费上限", () => {
  test("别的 Dot 花到了平台总的日上限：订阅登录的 Codex Dot 照常开下一轮，不被暂停", async () => {
    const driver = new FakeBrainDriver("codex");
    driver.result = { costSource: "unmetered" };
    const env = await setup({ driver, settings: { budget: { totalDailyUsd: 1 } } });
    // 第一轮：记下来源 unmetered（dotMetered 看最近一轮的来源）。
    env.send("你好");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    const firstTurn = env.host.store.find("dotTurns", { dotId: env.dotId })[0]!;
    expect(firstTurn.costSource).toBe("unmetered");

    // 另一个 Dot（直接给密钥、自报花费）这一轮花了 5 美元，平台总的日上限 1 美元到了。
    const otherDriver = new FakeBrainDriver("codex");
    otherDriver.result = { costSource: "agent_reported" };
    const other = createCodexDot(env.host, { name: "专员", role: "specialist" });
    const rtOther = new ExternalDotRuntime(other, { ...env.deps, driver: (k) => (k === "codex" ? otherDriver : null) });
    try {
      await rtOther.rotate(null);
      await rtOther.whenSettled();
      env.host.run("user", { type: "dot.message.send", payload: { dotId: other, text: "干活" } } as never);
      rtOther.deliver();
      await env.settle();
      await rtOther.whenSettled();
      otherDriver.session.emit({ type: "turn.started" });
      otherDriver.session.confirm();
      await rtOther.whenSettled();
      otherDriver.session.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null, costUsd: 5 });
      await env.settle();
      await rtOther.whenSettled();
      const spent = env.host.store.find("dotTurns", { dotId: other }).reduce((s, t) => s + (t.costUsd ?? 0), 0);
      expect(spent).toBe(5);

      // 订阅登录的 Dot 收到新消息：应该照常发给大脑，不因平台总上限暂停。
      const before = driver.session.accepted().length;
      env.send("再看一下");
      await env.settle();
      const dot = env.host.store.get("dots", env.dotId)!;
      expect({ paused: dot.status === "paused", pauseReason: dot.pauseReason, sentToBrain: driver.session.accepted().length > before }).toEqual({
        paused: false,
        pauseReason: null,
        sentToBrain: true,
      });
    } finally {
      await rtOther.stop();
    }
  });

  test("订阅登录的 Codex Dot 额度用完暂停，到点恢复时平台总上限已经到了：照常恢复（不改成 total_cost 的暂停）", async () => {
    const driver = new FakeBrainDriver("codex");
    driver.result = { costSource: "unmetered" };
    const env = await setup({ driver, settings: { budget: { totalDailyUsd: 1 } } });
    env.send("你好");
    await env.settle();
    await startTurn(env);
    // 额度用完（Codex 的 usageLimitExceeded）：这一轮结束，dot.pause account_limit。
    const resetsAt = new Date(env.host.clock.nowMs() + 3_600_000).toISOString();
    driver.session.emit({ type: "limit.reached", resetsAt });
    await endTurn(env, driver.session, { status: "failed", errorKind: "usage_limit", message: "额度用完" });
    const paused = env.host.store.get("dots", env.dotId)!;
    expect({ status: paused.status, reason: paused.pauseReason }).toEqual({ status: "paused", reason: "account_limit" });
    expect(env.host.store.find("dotTurns", { dotId: env.dotId })[0]!.costSource).toBe("unmetered");

    // 期间另一个 Dot 花了 5 美元，平台总的日上限 1 美元到了。
    const otherDriver = new FakeBrainDriver("codex");
    otherDriver.result = { costSource: "agent_reported" };
    const other = createCodexDot(env.host, { name: "专员", role: "specialist" });
    const rtOther = new ExternalDotRuntime(other, { ...env.deps, driver: (k) => (k === "codex" ? otherDriver : null) });
    try {
      await rtOther.rotate(null);
      await rtOther.whenSettled();
      env.host.run("user", { type: "dot.message.send", payload: { dotId: other, text: "干活" } } as never);
      rtOther.deliver();
      await env.settle();
      await rtOther.whenSettled();
      otherDriver.session.emit({ type: "turn.started" });
      otherDriver.session.confirm();
      await rtOther.whenSettled();
      otherDriver.session.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null, costUsd: 5 });
      await env.settle();
      await rtOther.whenSettled();

      // 到点（平台的定时器提交 dot.limit_resume_due）：不计量的 Dot 应该恢复。
      const until = env.host.store.get("dots", env.dotId)!.pausedUntil!;
      env.host.run("timer", { type: "dot.limit_resume_due", payload: { dotId: env.dotId, pausedUntil: until } } as never);
      await env.settle();
      const dot = env.host.store.get("dots", env.dotId)!;
      expect({ paused: dot.status === "paused", pauseReason: dot.pauseReason }).toEqual({ paused: false, pauseReason: null });
    } finally {
      await rtOther.stop();
    }
  });
});
