// SPDX-License-Identifier: GPL-3.0-or-later
// 对抗审查（A 块）：用量读数、压缩、花费上限（m5-spec 2.11、2.12）。
import { describe, expect, test } from "vitest";
import { endTurn, setup, startTurn, usage, type Env } from "./review-a-harness.ts";

function latestCompaction(env: Env) {
  return env.host.store.find("dotCompactions", { dotId: env.dotId }, { orderBy: "startedAt", desc: true, limit: 1 })[0]!;
}

describe("review-a：对方压缩后读数（2.11）", () => {
  test("一轮中途对方自己压缩：这一轮结束时不能把压缩前的真实读数当成现在的 exact 读数，也不能补成 tokensAfter", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "好", tool: null, data: null } });
    s.emit(usage(160_000));
    await env.settle();
    s.emit({ type: "item", item: { kind: "compaction", nativeId: "cmp1", text: null, tool: null, data: null } });
    s.emit({ type: "compaction", by: "brain", ok: true, preTokens: 160_000, postTokensEstimate: 20_000 });
    await env.settle();
    s.emit(usage(25_000, "estimate"));
    await env.settle();
    await endTurn(env);
    const c = env.host.store.find("dotCompactions", { dotId: env.dotId }).find((x) => x.by === "brain")!;
    // 压缩之后还没有新的真实读数：读数应该是估计，tokensAfter 还没补记。
    expect({ usage: env.session().usage?.quality, usageTokens: env.session().usage?.tokens, tokensAfter: c.tokensAfter }).toEqual({
      usage: "estimate",
      usageTokens: expect.any(Number),
      tokensAfter: null,
    });
    expect(env.session().usage!.tokens).toBeLessThan(160_000);
  });
});

describe("review-a：效果不好按压缩后第一条真实读数（2.12）", () => {
  test("主动压缩后第一条真实读数低于触发点，这一轮后来涨过触发点：不算失败，tokensAfter 是第一条", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit(usage(150_000));
    await endTurn(env);
    const id = latestCompaction(env).id;
    const run = env.rt.compact(id);
    await env.settle();
    await startTurn(env); // 存记忆那一轮
    await endTurn(env);
    s.emit({ type: "compaction", by: "opendots", ok: true, preTokens: 150_000, postTokensEstimate: 20_000 });
    await run;
    await env.settle();
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "native" });
    env.send("二");
    await env.settle();
    await startTurn(env);
    s.emit(usage(30_000)); // 压缩后第一条真实读数：远低于触发点（144000）
    await env.settle();
    s.emit(usage(146_000)); // 这一轮里工具结果多，涨过触发点
    await endTurn(env);
    const sessions = env.host.store.find("dotSessions", { dotId: env.dotId });
    expect({ tokensAfter: env.host.store.get("dotCompactions", id)!.tokensAfter, compactFailures: sessions.map((x) => x.compactFailures) }).toEqual({
      tokensAfter: 30_000,
      compactFailures: [0],
    });
  });
});

describe("review-a：存记忆那一轮被花费上限挡住（2.12）", () => {
  test("这一轮记 budget、Dot 暂停：压缩停在 saving_memory，不记 memoryFlush=done", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit(usage(150_000));
    await endTurn(env);
    const id = latestCompaction(env).id;
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "saving_memory" });
    const run = env.rt.compact(id);
    await env.settle();
    expect(s.last().text).toContain("kind=compaction_flush");
    await startTurn(env);
    // 代理回"到上限"，驱动映射成 errorKind budget（m5-spec 6.5）。
    await endTurn(env, s, { status: "failed", errorKind: "budget", message: "到了花费上限" });
    await run;
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused" });
    const c = env.host.store.get("dotCompactions", id)!;
    expect({ status: c.status, memoryFlush: c.memoryFlush }).toEqual({ status: "saving_memory", memoryFlush: "pending" });
  });
});

describe("review-a：紧急压缩一再失败（2.12 第二层兜底）", () => {
  test("越过硬线的主动压缩失败到 autoFailuresMax 次：下一次改走接替（或进 context_full），不能一直在旧线程上重试", async () => {
    const env = await setup({ settings: { compaction: { autoFailuresMax: 2 } } });
    for (let i = 0; i < 3; i++) {
      env.send(`第 ${i} 批`);
      await env.settle();
      await startTurn(env);
      env.driver.session.emit(usage(175_000)); // 硬线 171000 之上
      await endTurn(env);
      const c = env.host.store.find("dotCompactions", { dotId: env.dotId }, { orderBy: "startedAt", desc: true, limit: 1 })[0]!;
      const run = env.rt.compact(c.id);
      await env.settle();
      if (!env.driver.session.calls.includes("compact")) {
        await run;
        break;
      }
      env.driver.session.emit({ type: "compaction", by: "opendots", ok: false, preTokens: 175_000, postTokensEstimate: null });
      await run;
      await env.settle();
      env.driver.session.calls.length = 0;
    }
    const all = env.host.store.find("dotCompactions", { dotId: env.dotId }, { orderBy: "startedAt" });
    const dot = env.host.store.get("dots", env.dotId)!;
    // 前两次失败之后，第三次应该是接替（method handover）或者 Dot 进了 context_full。
    expect({
      compactions: all.map((c) => `${c.trigger}:${c.status}:${c.method}`),
      compactFailures: env.session().compactFailures,
      dotStatus: dot.status,
      handoverOrFull: all.some((c) => c.method === "handover") || dot.status === "context_full",
    }).toEqual({ compactions: expect.anything(), compactFailures: expect.anything(), dotStatus: expect.anything(), handoverOrFull: true });
  });
});
