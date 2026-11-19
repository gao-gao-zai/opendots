// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 128（m5-spec 12.4，G2 跨块：B 块的 Claude 大脑 × C 块的代理和预算）：Claude Dot 经代理。
// - 花费记进 Dot：代理按 Dot 会话（owner dot）记用量、按条目的单价算钱，每一轮 dot.turn.record 带 costUsd、costSource proxy_estimate
//   （2.15 的表、4.11、6.1、6.2 末条）。
// - 到了 Dot 的日上限：代理拒绝这个令牌的新请求，回专用错误（402、billing_error、opendots_budget_cap: 前缀、x-should-retry: false，
//   4.11、V29）；runner 认成 budget（不是 other，也不是额度用完）；这一轮停下，Dot 暂停（daily_cost，记下周期），通知你一次（6.5）；
//   暂停时结束进程、作废代理令牌（2.13、4.11）；投给它的消息留在 pending（6.5 表）。
// - 存记忆那一轮中途到上限（2.12 末几段）：暂停，不算压缩失败（compactFailures 不加，不走接替），压缩记录停在 saving_memory。
// - 第二天巡检 budget_period 自动恢复（6.6），从停下的阶段接着做（2.12：saving_memory 重开一轮存记忆）。
// 假的只有 runner（FakeClaudeRunner，Dot 模式）和本机的假上游；代理、挡板、花费记账、驱动、运行时、/dot-mcp、核心、看门狗都是真的。
// 假 runner 的一次模型请求真的发给平台代理（带 Dot 的代理令牌）；被挡住时照 CLI 的样子拼出 result，交给真的 runner 的 resultOutcome
// 认（m5-g2-helpers.ts 的 requests、cliOutcome）。
import { afterEach, expect, test, vi } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { BUDGET_CAP_PREFIX } from "../../server/src/proxy/server.ts";
import type { FakeClaudeDotSession } from "../src/index.ts";
import { ANTHROPIC_KEY, runnerSession, sessionOf, settleAll, tell, untilAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";
import { REQUEST_USD, callModel, claudeDotViaProxy, cliOutcome, fakeUpstream, localDate, nextLocalMidnight, requests, type FakeUpstream, type ProxyReply } from "./m5-g2-helpers.ts";

vi.setConfig({ testTimeout: 120_000 });

let m: ClaudeDotScenario | null = null;
let up: FakeUpstream | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
  await up?.close();
  up = null;
});

const MIN = 60_000;
/** Dot 的日上限：一次请求 0.2 美元，第三次请求时（已花 0.6）挡住。 */
const DAILY_CAP = 0.5;
/** dot.turn.record 的 errorKind 里算"失败"的（会让 Dot 进 error、算压缩失败的）。 */
const FAILURE_KINDS = ["other", "context_overflow", "retry_exhausted"];

/** 推到本地的明天零点之后几分钟：巡检第一次检查就提交 budget_period（6.6）。 */
async function nextDay(c: ClaudeDotScenario): Promise<void> {
  const { sc, clock } = c;
  const midnight = nextLocalMidnight(clock.peekMs());
  await sc.advanceBy(midnight - clock.peekMs() - 2 * MIN, 10 * MIN);
  await settleAll(sc, c.fake);
  // 0 点前：还暂停着。
  expect(sc.get("dots", c.dotId).status).toBe("paused");
  await sc.advanceBy(4 * MIN);
  await settleAll(sc, c.fake);
}

function expectBudgetRejection(r: ProxyReply): void {
  expect(r.status).toBe(402);
  expect(r.headers.get("x-should-retry")).toBe("false");
  expect(r.body?.error?.type).toBe("billing_error");
  expect(r.body?.error?.message?.startsWith(BUDGET_CAP_PREFIX)).toBe(true);
}

test("128 Claude Dot 经代理：花费记进 Dot（proxy_estimate）；到日上限 → 代理回专用错误、驱动报 budget、这一轮停下、Dot 暂停；第二天自动恢复", async () => {
  const replies: ProxyReply[] = [];
  /** 每一批发几次模型请求。 */
  let perTurn = 1;
  up = await fakeUpstream();
  m = await claudeDotViaProxy({
    upstreamUrl: up.url,
    runner: {
      dotScript: async (s) => {
        if ((await requests(s, perTurn, replies)) === "blocked") return;
        s.text("好的。");
        s.usage({ contextTokens: 20_000 });
        s.endTurn("completed");
      },
    },
  });
  const { sc, dotId, fake } = m;
  await sc.run("user", { type: "dot.update", payload: { dotId, budget: { daily: { kind: "usd", usd: DAILY_CAP } } } });
  const today = localDate(m.clock.peekMs());

  // ======== 第一批：一次模型请求，经代理，花费记进 Dot ========
  const d1 = await tell(m, "帮我看看项目");
  expect(sc.get("deliveries", d1).status).toBe("delivered");
  const s0 = sessionOf(m);
  const rs0 = runnerSession(m);
  // 经代理：Claude 进程拿到的是代理地址和代理令牌（不是真密钥）；上游收到的是真密钥。
  expect(rs0.params.auth).toBe("api_key");
  expect(rs0.params.modelApi?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
  expect(rs0.params.modelApi?.token).not.toBe(ANTHROPIC_KEY);
  expect(JSON.stringify(rs0.params)).not.toContain(ANTHROPIC_KEY);
  expect(replies.map((r) => r.status)).toEqual([200]);
  expect(up.seen).toEqual([{ url: "/v1/messages", key: ANTHROPIC_KEY }]);
  const t1 = sc.find("dotTurns", { sessionId: s0.id });
  expect(t1).toHaveLength(1);
  expect(t1[0]).toMatchObject({ purpose: "batch", errorKind: null, costSource: "proxy_estimate" });
  expect(t1[0]!.costUsd).toBeCloseTo(REQUEST_USD, 9);
  expect(sc.get("dots", dotId).status).toBe("idle");

  // ======== 第二批：这一轮里第三次请求时到了日上限 ========
  perTurn = 5;
  const spawnsBefore = fake.spawns.length;
  const d2 = await tell(m, "再仔细看看测试");
  expect(sc.get("deliveries", d2).status).toBe("delivered");
  // 前两次照常转发（0.2 + 0.4 < 0.5）；第三次（今天已花 0.6）代理回专用错误，没有转给上游。
  expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 402]);
  expect(up.seen).toHaveLength(3);
  const rejected = replies.at(-1)!;
  expectBudgetRejection(rejected);
  // CLI 把它写进 result（"API Error: 402 opendots_budget_cap: …"），runner 认成 budget：不是 other，也不是额度用完（usage_limit）。
  expect(cliOutcome(rejected)).toMatchObject({ status: "failed", failure: { kind: "budget" }, limit: null });

  // ---- 这一轮停下：记两次请求的花费（proxy_estimate），不算失败（不让 Dot 进 error） ----
  const t2 = sc.find("dotTurns", { sessionId: s0.id }).find((t) => t.id !== t1[0]!.id)!;
  expect(t2).toMatchObject({ purpose: "batch", costSource: "proxy_estimate" });
  expect(t2.endedAt).not.toBeNull();
  expect(t2.costUsd).toBeCloseTo(2 * REQUEST_USD, 9);
  expect(t2.errorKind).not.toBeNull();
  expect(FAILURE_KINDS).not.toContain(t2.errorKind);
  expect(t2.errorMessage ?? "").toContain(BUDGET_CAP_PREFIX);
  expect(sc.find("notifications", { kind: "dot_error" })).toHaveLength(0);

  // ---- Dot 暂停：daily_cost，记下今天；通知你一次；进程结束；令牌作废 ----
  expect(sc.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost", pausedPeriod: today });
  const reached = sc.find("notifications", { kind: "budget_reached" });
  expect(reached).toHaveLength(1);
  expect(reached[0]!.dotId).toBe(dotId);
  expect(sc.find("processes", { ownerKind: "dot", ownerId: dotId }).every((p) => p.status !== "running")).toBe(true);
  const stale = await callModel(rs0);
  expect(stale.status).toBe(401);
  expect(up.seen).toHaveLength(3);
  // 没有压缩、没有接替：还是同一个会话。
  expect(sc.find("dotCompactions", { dotId })).toEqual([]);
  expect(sessionOf(m)).toMatchObject({ id: s0.id, compactFailures: 0 });

  // ---- 暂停期间你发的消息留在 pending，不起进程 ----
  const d3 = await tell(m, "额度恢复了再接着看");
  expect(sc.get("deliveries", d3).status).toBe("pending");
  expect(fake.spawns.length).toBe(spawnsBefore);
  // 巡检几次：不重复通知、不恢复。
  await sc.advanceBy(3 * MIN);
  expect(sc.get("dots", dotId).status).toBe("paused");
  expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(1);

  // ======== 第二天：巡检 budget_period 自动恢复，通知你，pending 的消息送进恢复的会话 ========
  perTurn = 1;
  await nextDay(m);
  await untilAll(m, "第二天自动恢复、你那句送达", () => sc.get("deliveries", d3).status === "delivered" && sc.get("dots", dotId).status === "idle");
  expect(sc.get("dots", dotId)).toMatchObject({ pauseReason: null, pausedPeriod: null });
  const resumed = sc.find("notifications", { kind: "budget_resumed" });
  expect(resumed).toHaveLength(1);
  expect(resumed[0]!.dotId).toBe(dotId);
  // 同一个 Claude 会话（恢复，不是接替）；新的一代进程拿到新的代理令牌。
  const rs1 = runnerSession(m);
  expect(rs1).not.toBe(rs0);
  expect(rs1.params.resume).toEqual({ nativeThreadId: rs0.nativeThreadId });
  expect(rs1.params.modelApi?.token).not.toBe(rs0.params.modelApi?.token);
  expect(sessionOf(m).id).toBe(s0.id);
  const items = parseEnvelope(rs1.turns.at(-1)!.text, s0.nonce).items.filter((i) => i.attrs.delivery !== undefined);
  expect(items.map((i) => [i.kind, i.attrs.delivery])).toEqual([["user_message", d3]]);
  // 新的一天从零算：这一轮照常转发、照常记花费。
  expect(replies.at(-1)!.status).toBe(200);
  expect(up.seen).toHaveLength(4);
  const t3 = sc.find("dotTurns", { sessionId: s0.id }).at(-1)!;
  expect(t3).toMatchObject({ purpose: "batch", errorKind: null, costSource: "proxy_estimate" });
  expect(t3.costUsd).toBeCloseTo(REQUEST_USD, 9);
  expect(sc.find("dotCompactions", { dotId })).toEqual([]);
  expect(fake.errors).toEqual([]);
});

/**
 * 轮次脚本：普通的一批发一次请求、读数 140000（过了触发点 floor(min(200000, 167000) × 0.8) = 133600，没到硬线），
 * 一轮结束后主动压缩；存记忆那一轮先发一次请求、存一条记忆，再接着发请求，到上限时被代理挡住（第一次存记忆）。
 */
function flushRunner(out: { flushes: FakeClaudeDotSession[]; saved: { isError: boolean }[]; replies: ProxyReply[]; reading: number }) {
  return {
    dotScript: async (s: FakeClaudeDotSession, t: { text: string }) => {
      if (t.text.includes("kind=compaction_flush")) {
        out.flushes.push(s);
        if ((await requests(s, 1, out.replies)) === "blocked") return;
        out.saved.push(
          await s.callTool("memory_create", {
            type: "fact",
            title: `周报的格式 ${out.saved.length + 1}`,
            description: "用户要的周报格式",
            body: "周报按项目分节，每节先写结论。",
            origin: "user",
            reason: "压缩前存下用户说过的偏好",
          }),
        );
        // 第一次存记忆：接着做，直到被代理挡住；第二天那一次：存完就结束。
        if (out.flushes.length === 1 && (await requests(s, 5, out.replies)) === "blocked") return;
        s.text("记好了。");
        s.usage({ contextTokens: 141_000 });
        s.endTurn("completed");
        return;
      }
      if ((await requests(s, 1, out.replies)) === "blocked") return;
      s.text("收到。");
      s.usage({ contextTokens: out.reading });
      s.endTurn("completed");
    },
  };
}

test("128b 存记忆那一轮中途到上限 → 暂停，compactFailures 不加，压缩记录停在 saving_memory → 第二天自动恢复 → 从存记忆接着做", async () => {
  const out = { flushes: [] as FakeClaudeDotSession[], saved: [] as { isError: boolean }[], replies: [] as ProxyReply[], reading: 140_000 };
  up = await fakeUpstream();
  m = await claudeDotViaProxy({ upstreamUrl: up.url, runner: flushRunner(out) });
  const { sc, dotId, fake } = m;
  await sc.run("user", { type: "dot.update", payload: { dotId, budget: { daily: { kind: "usd", usd: DAILY_CAP } } } });
  const today = localDate(m.clock.peekMs());

  // ======== 一批（0.2）→ 读数过触发点 → 主动压缩，第 1 步存记忆：存了一条，第三次请求时到上限 ========
  const d1 = await tell(m, "周报按项目分节写，每节先写结论");
  expect(sc.get("deliveries", d1).status).toBe("delivered");
  const s0 = sessionOf(m);
  const rs0 = runnerSession(m);
  expect(out.flushes).toEqual([rs0]);
  // 存记忆那一轮：一次请求、存记忆、再一次请求（今天已花 0.6），下一次被挡住。
  expect(out.replies.map((r) => r.status)).toEqual([200, 200, 200, 402]);
  expectBudgetRejection(out.replies.at(-1)!);
  expect(up.seen).toHaveLength(3);
  expect(out.saved).toEqual([expect.objectContaining({ isError: false })]);
  expect(sc.find("memories", { dotId })).toHaveLength(1);

  // ---- 暂停（daily_cost），不算压缩失败：压缩记录停在 saving_memory，compactFailures 不加，没有接替、没有新会话 ----
  expect(sc.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost", pausedPeriod: today, currentSessionId: s0.id });
  const comps = sc.find("dotCompactions", { dotId });
  expect(comps).toHaveLength(1);
  const c = comps[0]!;
  expect(c).toMatchObject({ sessionId: s0.id, trigger: "threshold", status: "saving_memory", memoryFlush: "pending", newSessionId: null, error: null });
  expect(c.method).not.toBe("handover");
  expect(sessionOf(m)).toMatchObject({ id: s0.id, status: "active", compactFailures: 0 });
  expect(sc.find("notifications", { kind: "compaction_failed" })).toHaveLength(0);
  expect(sc.find("notifications", { kind: "dot_error" })).toHaveLength(0);
  expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(1);
  // 存记忆那一轮：purpose memory_flush，花费记进 Dot（两次请求），不算失败；没有发压缩请求。
  const flush1 = sc.find("dotTurns", { sessionId: s0.id }).filter((t) => t.purpose === "memory_flush");
  expect(flush1).toHaveLength(1);
  expect(flush1[0]).toMatchObject({ costSource: "proxy_estimate" });
  expect(flush1[0]!.endedAt).not.toBeNull();
  expect(flush1[0]!.costUsd).toBeCloseTo(2 * REQUEST_USD, 9);
  expect(flush1[0]!.errorKind).not.toBeNull();
  expect(FAILURE_KINDS).not.toContain(flush1[0]!.errorKind);
  expect(rs0.compactions).toEqual([]);
  // 进程结束（2.13）。
  expect(sc.find("processes", { ownerKind: "dot", ownerId: dotId }).every((p) => p.status !== "running")).toBe(true);

  // 巡检几次：还停在 saving_memory。
  await sc.advanceBy(3 * MIN);
  expect(sc.get("dotCompactions", c.id)).toMatchObject({ status: "saving_memory", memoryFlush: "pending" });
  expect(sessionOf(m).compactFailures).toBe(0);

  // ======== 第二天：自动恢复，从存记忆接着做：恢复同一个 Claude 会话，重开一轮存记忆，再 session.compact，补回 ========
  await nextDay(m);
  await untilAll(m, "第二天自动恢复、压缩做完", () => sc.get("dotCompactions", c.id).status === "completed" && sc.get("dots", dotId).status === "idle");
  expect(sc.find("notifications", { kind: "budget_resumed" })).toHaveLength(1);
  expect(out.flushes).toHaveLength(2);
  const rs1 = out.flushes[1]!;
  expect(rs1).not.toBe(rs0);
  expect(rs1.params.resume).toEqual({ nativeThreadId: rs0.nativeThreadId });
  // 恢复后的第一轮就是存记忆（输入只有平台的 compaction_flush 条目），不是普通的一批。
  expect(rs1.turns).toHaveLength(1);
  expect(parseEnvelope(rs1.turns[0]!.text, s0.nonce).items.map((i) => [i.source, i.kind])).toEqual([["platform", "compaction_flush"]]);
  expect(out.replies.at(-1)!.status).toBe(200);
  expect(sc.find("memories", { dotId })).toHaveLength(2);
  // 然后 session.compact，补回；同一条压缩记录做完：native、存记忆 done、没换会话。
  expect(rs1.compactions).toHaveLength(1);
  expect(sc.find("dotCompactions", { dotId })).toHaveLength(1);
  expect(sc.get("dotCompactions", c.id)).toMatchObject({ sessionId: s0.id, trigger: "threshold", status: "completed", method: "native", memoryFlush: "done", newSessionId: null });
  expect(sessionOf(m)).toMatchObject({ id: s0.id, compactFailures: 0 });
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false, pauseReason: null });
  const turns = sc.find("dotTurns", { sessionId: s0.id });
  expect(turns.filter((t) => t.purpose === "memory_flush")).toHaveLength(2);
  expect(turns.filter((t) => t.purpose === "compaction_summary")).toHaveLength(1);
  // 第二天存记忆那一轮的花费照常记进 Dot。
  const flush2 = turns.filter((t) => t.purpose === "memory_flush").at(-1)!;
  expect(flush2).toMatchObject({ errorKind: null, costSource: "proxy_estimate" });
  expect(flush2.costUsd).toBeCloseTo(REQUEST_USD, 9);
  // 压缩记录的花费是它的几轮之和（m3-spec 7.11）：两轮存记忆（到上限停下的那一轮也算）加 compact 那一轮。
  const done = sc.get("dotCompactions", c.id);
  expect([...done.turnIds].sort()).toEqual(turns.filter((t) => t.purpose !== "batch").map((t) => t.id).sort());
  expect(done.costUsd).toBeCloseTo(3 * REQUEST_USD, 9);
  expect(sc.find("notifications", { kind: "compaction_failed" })).toHaveLength(0);
  expect(fake.errors).toEqual([]);
});
