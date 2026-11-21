// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 142 后半（m5-spec 6.1、6.8）：单价未知的模型先不计入、通知你一次；你在条目里填了单价之后，代理按它算（priceRef 是条目编号）。
// 真实的模型接口代理加一个本机的假上游（回声请求里的模型名），不联网、不调模型。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CLAUDE_RUNTIME_ID, type ModelPrice } from "@opendots/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FakeClaudeRunner, FakeClaudeSession, Scenario } from "../src/index.ts";
import { ANTHROPIC_KEY, ANTHROPIC_SECRET, claudeScenario, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";

vi.setConfig({ testTimeout: 120_000 });

const MODEL = "mystery-model-x";
const PRICE: ModelPrice = { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.2, cacheWritePerM: 2.5 };

let s: Scenario | null = null;
let upstream: Server;
let upstreamUrl = "";

beforeEach(async () => {
  upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const model = (JSON.parse(body) as { model: string }).model;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model, usage: { input_tokens: 100_000, output_tokens: 1000 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await s?.close();
  s = null;
  await new Promise<void>((r) => {
    upstream.close(() => r());
    upstream.closeAllConnections();
  });
});

async function callModel(sess: FakeClaudeSession, model: string): Promise<void> {
  const api = sess.params.modelApi!;
  const res = await fetch(`${api.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": api.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
  });
  await res.arrayBuffer();
}

/** 派一个 Agent，它这一轮发一次模型请求就交报告；返回这一轮记下的花费。 */
async function spawnOnce(sc: Scenario, fake: FakeClaudeRunner, title: string) {
  const workspaceId = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  const spawn = await sc.dotTool<SpawnResult>("agent_spawn", { title, brief: "look, then submit_report", workspaceId, preset: "read_only", agent: "claude" });
  await sc.run("user", { type: "request.respond", payload: { requestId: spawn.approvalRequestId!, by: "user", optionId: "approve", text: null } });
  await fake.waitSession(spawn.agentId);
  await sc.waitFor("turn exists", () => !!sc.get("agents", spawn.agentId).currentTurnId);
  const turnId = sc.get("agents", spawn.agentId).currentTurnId!;
  await untilAll(sc, fake, "turn completed and recorded", () => sc.get("agentTurns", turnId).status === "completed" && sc.get("agentTurns", turnId).spend?.complete === true);
  return sc.get("agentTurns", turnId).spend!;
}

test("场景 142：单价未知时不计入、通知一次；条目填了单价后按它算，priceRef 是条目编号，不再通知", async () => {
  const made = await claudeScenario({
    script: async (sess, turn) => {
      if (turn.index !== 0) return;
      await callModel(sess, MODEL);
      await sess.submitReport({ summary: "done" });
      sess.endTurn("completed");
    },
  });
  s = made.sc;
  const { sc, fake } = made;
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, budget: { daily: { kind: "usd", usd: 100 } } } });
  await sc.putSecret(ANTHROPIC_SECRET, ANTHROPIC_KEY);
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl, secretName: ANTHROPIC_SECRET, useProxy: true } } });
  await untilAll(sc, fake, "Claude ready", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");

  // 目录里没有这个模型：花费为 null（不计入上限），通知你一次。
  const before = await spawnOnce(sc, fake, "first");
  expect(before).toMatchObject({ source: "proxy_estimate", model: MODEL, costUsd: null, priceRef: null, inputTokens: 100_000, outputTokens: 1000 });
  expect(sc.find("notifications", { kind: "price_unknown" })).toHaveLength(1);

  // 你在条目里填上单价：不重新检测，之后按它算。
  const out = await sc.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, price: PRICE } });
  expect(out).toMatchObject({ probing: false });
  expect(sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).price).toEqual(PRICE);
  const after = await spawnOnce(sc, fake, "second");
  expect(after.priceRef).toBe(CLAUDE_RUNTIME_ID);
  expect(after.costUsd).toBeCloseTo((100_000 * PRICE.inputPerM + 1000 * PRICE.outputPerM) / 1_000_000, 9);
  expect(after.unpricedModels ?? []).toEqual([]);
  expect(sc.find("notifications", { kind: "price_unknown" })).toHaveLength(1);

  // 清掉单价（null）：回到按目录查。
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, price: null } });
  expect(sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).price).toBeNull();
});
