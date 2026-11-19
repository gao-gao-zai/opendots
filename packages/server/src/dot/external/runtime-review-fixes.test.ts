// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 A 块对抗审查之后的修复（ExternalDotRuntime 这边）：审查报告里没有现成测试的几条，和场景测试找到的产品缺陷，
// 在这里按运行时复现。布置用 review-a-harness.ts（CoreHost + FakeBrainDriver）。
import { describe, expect, test } from "vitest";
import { endTurn, setup, startTurn, usage, type Env } from "./review-a-harness.ts";

function latestCompaction(env: Env) {
  return env.host.store.find("dotCompactions", { dotId: env.dotId }, { orderBy: "startedAt", desc: true, limit: 1 })[0]!;
}

/** 一批之后读数过了触发点：开了一次阈值压缩（saving_memory）。 */
async function toCompaction(env: Env): Promise<string> {
  env.send("一");
  await env.settle();
  await startTurn(env);
  env.driver.session.emit(usage(150_000));
  await endTurn(env);
  const c = latestCompaction(env);
  expect(c).toMatchObject({ status: "saving_memory", trigger: "threshold" });
  return c.id;
}

describe("暂停停下的压缩，恢复后接着做（A-PAUSE-COMPACT、A-COMPACT-STALL，m5-spec 2.12、2.14）", () => {
  test("存记忆那一轮里你暂停：打断、结束进程，压缩停在 saving_memory；恢复后排 dot.compact，重开一轮存记忆", async () => {
    const env = await setup();
    const id = await toCompaction(env);
    const first = env.driver.session;
    const run = env.rt.compact(id);
    await env.settle();
    expect(first.last().text).toContain("kind=compaction_flush");
    await startTurn(env);
    env.host.run("user", { type: "dot.pause", payload: { dotId: env.dotId } } as never);
    await run;
    await env.settle();
    expect(first.calls).toContain("interrupt");
    expect(first.closed).toBe(true);
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "saving_memory", memoryFlush: "pending" });
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", compacting: true });
    // 那一轮记 aborted，purpose 还是 memory_flush；之后的轮次不会被当成存记忆。
    const turns = env.host.store.find("dotTurns", { dotId: env.dotId }, { orderBy: "startedAt" });
    expect(turns.map((t) => `${t.purpose}:${t.errorKind}`)).toEqual(["batch:null", "memory_flush:aborted"]);

    const before = env.host.effects.filter((e) => e.type === "dot.compact").length;
    env.host.run("user", { type: "dot.resume", payload: { dotId: env.dotId } } as never);
    expect(env.host.effects.filter((e) => e.type === "dot.compact").length).toBe(before + 1);
    // dot.compact 动作（执行器跑）：从存记忆接着做。
    const again = env.rt.compact(id);
    await env.settle();
    const second = env.driver.session;
    expect(second).not.toBe(first);
    expect(second.last().text).toContain("kind=compaction_flush");
    await startTurn(env, second);
    await endTurn(env, second);
    second.emit({ type: "compaction", by: "opendots", ok: true, preTokens: 150_000, postTokensEstimate: 20_000 });
    await again;
    await env.settle();
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "native", memoryFlush: "done" });
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "idle", compacting: false });
  });

  test("对方压缩那一轮里自动暂停（额度用完）：打断、结束进程，压缩停在 summarizing；不算失败", async () => {
    const env = await setup();
    const id = await toCompaction(env);
    const s = env.driver.session;
    const run = env.rt.compact(id);
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    expect(s.calls).toContain("compact");
    s.emit({ type: "turn.started" });
    await env.settle();
    s.emit({ type: "limit.reached", resetsAt: "2026-11-20T00:00:00.000Z" });
    await run;
    await env.settle();
    expect(s.calls.filter((c) => c === "interrupt").length).toBeGreaterThan(0);
    expect(s.closed).toBe(true);
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "summarizing", error: null });
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "account_limit", compacting: true });
    expect(env.session().compactFailures).toBe(0);
  });
});
