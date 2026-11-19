// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 A 块对抗审查之后的修复（ExternalDotRuntime 这边）：审查报告里没有现成测试的几条，和场景测试找到的产品缺陷，
// 在这里按运行时复现。布置用 review-a-harness.ts（CoreHost + FakeBrainDriver）。
import { describe, expect, test } from "vitest";
import type { DotBrainDeliverHandle, DotBrainDeliverMode } from "@opendots/contracts";
import type { FakeBrainSession } from "../testing/fake-brain.ts";
import { RESEED_NOTE } from "./content.ts";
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

describe("接替的一次性摘要记一条轮次（场景 113b 的缺陷 D，m5-spec 2.12 第二层兜底第 2 步）", () => {
  test("purpose compaction_summary，记在旧会话上，算进这次压缩的 turnIds；成功时 errorKind 为空", async () => {
    const env = await setup();
    env.send("我想把首页改成深色");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    const old = env.session().id;
    const out = env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...env.host.store.get("dots", env.dotId)!.brain, effort: "high" } } } as never);
    const id = (out.result as { compactionId: string }).compactionId;
    const s = env.driver.session;
    const run = env.rt.compact(id);
    await env.settle();
    await startTurn(env); // 存记忆那一轮
    await endTurn(env);
    await run;
    await env.settle();
    expect(s.calls).toContain("summarize");
    const c = env.host.store.get("dotCompactions", id)!;
    expect(c).toMatchObject({ status: "completed", method: "handover", summary: "摘要：目标是做完任务。" });
    const turns = env.host.store.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns.map((t) => t.purpose)).toEqual(["batch", "memory_flush", "compaction_summary"]);
    expect([...c.turnIds].sort()).toEqual([turns[1]!.id, turns[2]!.id].sort());
    expect(turns[2]).toMatchObject({ errorKind: null, modelRequests: 1, endedAt: expect.any(String) });
  });

  test("摘要失败（不是花费上限）：那一轮记 other，改用平台说明接着换会话", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    const old = env.session().id;
    env.driver.session.summaryResult = new Error("模型出错");
    const out = env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...env.host.store.get("dots", env.dotId)!.brain, effort: "high" } } } as never);
    const id = (out.result as { compactionId: string }).compactionId;
    const run = env.rt.compact(id);
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    await run;
    await env.settle();
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "handover", summary: null });
    const turns = env.host.store.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns.map((t) => `${t.purpose}:${t.errorKind}`)).toEqual(["batch:null", "memory_flush:null", "compaction_summary:other"]);
  });
});

/**
 * 下一次这种方式的 deliver：对方先推 before 里的事件（Codex 在同一段输出里先推通知、再回响应），事件处理完再返回。
 * rejected 给了就照它拒绝。
 */
function beforeNextResponse(s: FakeBrainSession, mode: DotBrainDeliverMode, before: (h: DotBrainDeliverHandle) => void, rejected?: DotBrainDeliverHandle["rejected"]): void {
  const orig = s.deliver.bind(s);
  let used = false;
  s.deliver = async (text, m) => {
    if (used || m !== mode) return orig(text, m);
    used = true;
    if (rejected) s.rejections.unshift(rejected);
    const h = await orig(text, m);
    before(h);
    await new Promise((r) => setTimeout(r, 0));
    return h;
  };
}

const ENDED = { type: "turn.ended", status: "completed", errorKind: null, message: null } as const;

function sentWith(s: FakeBrainSession, deliveryId: string): string[] {
  return s.deliveries.filter((d) => d.text.includes(`delivery=${deliveryId}`)).map((d) => `${d.mode}:${d.rejected ?? "ok"}`);
}

/** 会话里带着这个投递的 user 消息条数（送达记了几次）。 */
function recorded(env: Env, deliveryId: string): number {
  return env.messages().filter((m) => m.role === "user" && JSON.stringify(m.message).includes(`delivery=${deliveryId}`)).length;
}

describe("插话和这一轮结束赛跑（场景 109c 的重复发送、缺陷 A，m5-spec 2.8）", () => {
  test("插话回 no_active_turn（turn.ended 先到）：同一批改开新的一轮，只发一次、只送达一次", async () => {
    const env = await setup();
    const d1 = env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    beforeNextResponse(s, "steer", () => {
      s.emit(usage(21_000));
      s.emit(ENDED);
    }, "no_active_turn");
    const d2 = env.send("二");
    await env.settle();
    await env.settle();
    expect(sentWith(s, d2)).toEqual(["steer:no_active_turn", "turn:ok"]);
    await startTurn(env);
    await endTurn(env);
    expect(env.delivery(d2).status).toBe("delivered");
    expect(sentWith(s, d2)).toEqual(["steer:no_active_turn", "turn:ok"]);
    expect([recorded(env, d1), recorded(env, d2)]).toEqual([1, 1]);
    const turns = env.host.store.find("dotTurns", { dotId: env.dotId }, { orderBy: "startedAt" });
    expect(turns.map((t) => `${t.purpose}:${t.errorKind}`)).toEqual(["batch:null", "batch:null"]);
  });
});

describe("主动压缩那一轮快结束时（场景 111b、111c 的缺陷 A，m5-spec 3.9）", () => {
  async function toCompactTurn(env: Env): Promise<{ id: string; run: Promise<void>; s: FakeBrainSession }> {
    const id = await toCompaction(env);
    const s = env.driver.session;
    const run = env.rt.compact(id);
    await env.settle();
    await startTurn(env); // 存记忆那一轮
    await endTurn(env);
    expect(s.calls).toContain("compact");
    s.emit({ type: "turn.started" }); // 压缩那一轮
    await env.settle();
    return { id, run, s };
  }

  test("111c 压缩完没有 pending 投递：不往压缩那一轮里插补发，也不开只有补发的轮次；下一批第一项是补发", async () => {
    const env = await setup();
    const { id, run, s } = await toCompactTurn(env);
    const n = s.deliveries.length;
    s.emit({ type: "compaction", by: "opendots", ok: true, preTokens: 150_000, postTokensEstimate: 20_000 });
    await run;
    await env.settle();
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "native" });
    expect(s.deliveries.length).toBe(n);
    s.emit(ENDED);
    await env.settle();
    expect(s.deliveries.length).toBe(n);
    expect(env.session().reseedPending).toBe(id);
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "idle", compacting: false });

    const d2 = env.send("二");
    await env.settle();
    expect(s.deliveries.length).toBe(n + 1);
    expect(s.last().mode).toBe("turn");
    expect(s.last().text).toContain(RESEED_NOTE);
    expect(s.last().text.indexOf(RESEED_NOTE)).toBeLessThan(s.last().text.indexOf(`delivery=${d2}`));
    await startTurn(env);
    await endTurn(env);
    expect(env.session().reseedPending).toBeNull();
    expect(recorded(env, d2)).toBe(1);
  });

  test("111b 压缩期间来了投递，压缩完成和那一轮结束一起到：补发和投递一起开一轮，只发一次", async () => {
    const env = await setup();
    const { id, run, s } = await toCompactTurn(env);
    const n = s.deliveries.length;
    const d2 = env.send("二");
    await env.settle();
    expect(s.deliveries.length).toBe(n);
    s.emit({ type: "compaction", by: "opendots", ok: true, preTokens: 150_000, postTokensEstimate: 20_000 });
    s.emit(ENDED);
    await run;
    await env.settle();
    await env.settle();
    expect(sentWith(s, d2)).toEqual(["turn:ok"]);
    expect(s.last().text).toContain(RESEED_NOTE);
    await startTurn(env);
    await endTurn(env);
    expect(env.delivery(d2).status).toBe("delivered");
    expect(sentWith(s, d2)).toEqual(["turn:ok"]);
    expect(recorded(env, d2)).toBe(1);
    expect(env.session().reseedPending).toBeNull();
    expect(env.host.store.get("dotCompactions", id)!.status).toBe("completed");
  });
});

describe("对方自己压缩以后的补发（场景 112c、112e，m5-spec 3.9、2.8）", () => {
  async function brainCompactsMidTurn(env: Env): Promise<FakeBrainSession> {
    env.send("一");
    await env.settle();
    await startTurn(env);
    return env.driver.session;
  }

  function compactNow(s: FakeBrainSession): void {
    s.emit({ type: "item", item: { kind: "compaction", nativeId: "cmp1", text: null, tool: null, data: null } });
    s.emit({ type: "compaction", by: "brain", ok: true, preTokens: 233_200, postTokensEstimate: 20_000 });
  }

  test("112c 补发的插话回 no_active_turn（这一轮刚好结束）：不开只有补发的轮次，放进下一轮输入的第一项", async () => {
    const env = await setup();
    const s = await brainCompactsMidTurn(env);
    beforeNextResponse(s, "steer", () => {
      s.emit(usage(41_000));
      s.emit(ENDED);
    }, "no_active_turn");
    compactNow(s);
    await env.settle();
    await env.settle();
    const c = env.host.store.find("dotCompactions", { dotId: env.dotId }).find((x) => x.by === "brain")!;
    const reseeds = s.deliveries.filter((d) => d.text.includes(RESEED_NOTE)).map((d) => `${d.mode}:${d.rejected ?? "ok"}`);
    expect(reseeds).toEqual(["steer:no_active_turn"]);
    expect(env.session().reseedPending).toBe(c.id);
    expect(env.host.store.get("dots", env.dotId)!.status).toBe("idle");

    const d2 = env.send("二");
    await env.settle();
    expect(s.last().mode).toBe("turn");
    expect(s.last().text).toContain(RESEED_NOTE);
    expect(s.last().text).toContain(`delivery=${d2}`);
    await startTurn(env);
    await endTurn(env);
    expect(env.session().reseedPending).toBeNull();
  });

  test("112e 补发的插话被接受、送达确认比响应先到：照样记下补发、清掉 reseedPending，之后不再补发", async () => {
    const env = await setup();
    const s = await brainCompactsMidTurn(env);
    beforeNextResponse(s, "steer", (h) => s.emit({ type: "delivered", handle: h.handle }));
    compactNow(s);
    await env.settle();
    await env.settle();
    const c = env.host.store.find("dotCompactions", { dotId: env.dotId }).find((x) => x.by === "brain")!;
    expect(s.deliveries.filter((d) => d.text.includes(RESEED_NOTE)).map((d) => d.mode)).toEqual(["steer"]);
    const reseedMsg = env.messages().find((m) => m.role === "user" && JSON.stringify(m.message).includes(RESEED_NOTE));
    expect(reseedMsg?.board).not.toBeNull();
    expect(env.session().reseedPending).toBeNull();
    s.emit(usage(41_000));
    await endTurn(env);
    const d2 = env.send("二");
    await env.settle();
    expect(s.last().text).toContain(`delivery=${d2}`);
    expect(s.last().text).not.toContain(RESEED_NOTE);
    expect(env.host.store.get("dotCompactions", c.id)!.status).toBe("completed");
  });
});

describe("自带工具的条目照样记下（场景 119，m5-spec 2.9）", () => {
  test("暂停、关掉会话时攒着的采样（大脑说的话、平台的说明）记成一条 excluded 的 assistant 消息", async () => {
    const env = await setup();
    env.send("看看根目录有什么");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "我先看看目录。", tool: null, data: null } });
    s.emit({ type: "item", item: { kind: "builtin_tool", nativeId: "x1", text: null, tool: "commandExecution", data: null } });
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "builtin_tool" });
    expect(s.closed).toBe(true);
    const assistant = env.messages().filter((m) => m.role === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0]!.excluded).toBe(true);
    const text = JSON.stringify(assistant[0]!.message);
    expect(text).toContain("我先看看目录。");
    expect(text).toContain("[平台] Codex 自带的 commandExecution 工具被调用了，平台已打断这一轮。");
  });

  test("推断出来的（unseen_tool，没有条目）：照实写分不清，暂停时带 builtinInferred，通知也照实写（m5-spec 2.16、3.3）", async () => {
    const env = await setup();
    env.send("算一下");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "builtin_tool", nativeId: null, text: "推断", tool: "unseen_tool", data: { inferred: true, turnId: "t" } } });
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "builtin_tool" });
    const text = JSON.stringify(env.messages().filter((m) => m.role === "assistant").map((m) => m.message));
    expect(text).toContain(
      "[平台] Codex 在这一轮里调用了一个看不见的工具（可能是自带工具真的执行了，也可能是模型试了一个不存在的工具），平台已打断这一轮并暂停 Dot。",
    );
    expect(text).not.toContain("自带的 unseen_tool");
    const n = env.host.store.find("notifications", {}).filter((x) => x.kind === "dot_builtin_tool");
    expect(n).toHaveLength(1);
    expect(n[0]!.title).toContain("Codex 在一轮里调用了一个看不见的工具");
    expect(n[0]!.body).toContain("也可能是模型试了一个不存在的工具");
    expect(n[0]!.body).not.toContain("没有关干净");
  });

  test("进程退出时攒着的采样也记下", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "说到一半", tool: null, data: null } });
    s.emit({ type: "exited", code: 137, reason: "killed" });
    await env.settle();
    const assistant = env.messages().filter((m) => m.role === "assistant");
    expect(assistant.map((m) => [m.excluded, JSON.stringify(m.message).includes("说到一半")])).toEqual([[true, true]]);
  });
});
