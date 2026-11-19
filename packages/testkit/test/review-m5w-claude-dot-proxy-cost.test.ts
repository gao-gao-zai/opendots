// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（m5 W）：Claude 大脑经平台的模型接口代理（默认的认证方式）时，Dot 轮次的花费记不下来，花费上限挡不住。
// m5-spec 2.15 的表：Claude、API 密钥经代理 → proxy_estimate，"代理按 Dot 会话记"，日、月上限"生效；到上限时代理拒绝这个令牌的
// 新请求（平台强制）"；6.3 capStatus 的 extraUsd；不变量 17、18。
// 生产里的 ExternalRuntimeDeps（dot/external.ts 的 rtDeps）没有接 proxy（DotProxyLedger：sessionCostUsd → modelProxy.dotSessionUsage …），
// runtime.endTurn 里 costSource === "proxy_estimate" && proxy 不成立，costUsd 一律 null；proxy/spend.ts 每次 dot.turn.updated 都
// markDotSessionRecorded，代理挡板的"还没记下的钱"随之清零 —— 上一轮花的钱哪儿都不算。
// 假的只有 runner 和本机的上游（不出门）；驱动、代理、运行时、核心都是真的。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CLAUDE_RUNTIME_ID } from "@opendots/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeClaudeRunner, type FakeClaudeDotSession } from "../src/index.ts";
import { ANTHROPIC_SECRET, claudeDotScenario, createClaudeDot, sessionOf, tell, untilAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";

vi.setConfig({ testTimeout: 120_000 });

let m: ClaudeDotScenario | null = null;
let upstream: Server;
let upstreamUrl = "";
let seen = 0;

beforeEach(async () => {
  seen = 0;
  upstream = createServer((req, res) => {
    seen++;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      // 100k 输入 + 1000 输出，claude-sonnet-4-5 目录单价约 $0.315 一次。
      res.end(JSON.stringify({ model: "claude-sonnet-4-5", usage: { input_tokens: 100_000, output_tokens: 1000 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await m?.sc.close();
  m = null;
  await new Promise<void>((r) => {
    upstream.close(() => r());
    upstream.closeAllConnections();
  });
});

/** Claude 进程里的一次模型请求：发给平台的代理，带这个 Dot 会话的代理令牌。 */
async function callModel(s: FakeClaudeDotSession): Promise<number> {
  const api = s.params.modelApi!;
  const res = await fetch(`${api.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": api.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
  });
  await res.arrayBuffer();
  return res.status;
}

/** 建一个 Claude 大脑的 Dot：条目用 API 密钥、经代理，上游指向本机的假服务。 */
async function setup(statuses: number[]): Promise<ClaudeDotScenario> {
  const fake = new FakeClaudeRunner({
    dotScript: async (s) => {
      statuses.push(await callModel(s));
      s.text("好的。");
      s.usage({ contextTokens: 20_000 });
      s.endTurn("completed");
    },
  });
  const c = await claudeDotScenario({ fake, createDot: false });
  await c.sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl, secretName: ANTHROPIC_SECRET, useProxy: true } },
  });
  await untilAll(c, "Claude 条目可用", () => c.sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
  c.dotId = await createClaudeDot(c, "克点");
  return c;
}

test("review-m5w：Claude 大脑经代理的一轮，花费（proxy_estimate）记进 Dot 轮次", async () => {
  const statuses: number[] = [];
  m = await setup(statuses);
  await tell(m, "看看这周的事");
  expect(statuses).toEqual([200]);
  expect(seen).toBe(1);
  const turns = m.sc.find("dotTurns", { sessionId: sessionOf(m).id }).filter((t) => t.purpose === "batch");
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ costSource: "proxy_estimate", errorKind: null });
  // 代理读到了这一轮的用量、按目录单价算了钱：这一轮应该记下 > 0 的花费。
  expect(turns[0]!.costUsd).not.toBeNull();
  expect(turns[0]!.costUsd!).toBeGreaterThan(0);
});

test("review-m5w：Claude 大脑经代理，第一轮花过了日上限 → 下一批不再开新的一轮（暂停 daily_cost），上游不再收到请求", async () => {
  const statuses: number[] = [];
  m = await setup(statuses);
  const { sc, dotId } = m;
  await sc.run("user", { type: "dot.update", payload: { dotId, budget: { daily: { kind: "usd", usd: 0.3 } } } });
  // 第一轮：一次请求约 $0.315，花过了 $0.3 的日上限（开始时还没到，放行）。
  await tell(m, "看看这周的事");
  expect(statuses).toEqual([200]);
  // 第二批：到了上限，不开新的一轮，Dot 暂停（daily_cost），投递留在 pending（m5-spec 2.15、6.5，不变量 18）。
  const d2 = await tell(m, "再看看下周的");
  expect(sc.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  expect(sc.get("deliveries", d2).status).toBe("pending");
  expect(seen).toBe(1);
});
