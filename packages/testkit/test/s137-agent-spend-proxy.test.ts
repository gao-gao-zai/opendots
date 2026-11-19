// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 137（m5-spec 6.1、6.2、12.4；不变量 17）：外部 Agent 的花费落盘。Claude Agent 经平台的代理调模型（上游是本机的假服务，不出门），
// 代理读用量、按目录的单价算钱，花费按轮次累计、每 5 秒最多提交一次，一轮结束时再提交一次、complete 为 true；
// 记的是累计值（替换不累加），旧的 seq 被忽略；平台进程崩溃时这一轮的 complete 留 false（最多丢 5 秒的用量），重启不重复记。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CLAUDE_RUNTIME_ID, ids, type AgentSpend } from "@opendots/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FakeClaudeRunner, FakeClaudeSession, Scenario } from "../src/index.ts";
import { ANTHROPIC_KEY, ANTHROPIC_SECRET, claudeScenario, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
let upstream: Server;
let upstreamUrl = "";
let seen: { url: string; key: string | undefined }[] = [];

beforeEach(async () => {
  seen = [];
  upstream = createServer((req, res) => {
    seen.push({ url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "claude-sonnet-4-5", usage: { input_tokens: 100_000, output_tokens: 1000 } }));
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

interface Gate {
  reached: Promise<void>;
  open: () => void;
  wait: () => Promise<void>;
}

function gate(): Gate {
  let hit!: () => void;
  let go!: () => void;
  const reached = new Promise<void>((r) => (hit = r));
  const released = new Promise<void>((r) => (go = r));
  return {
    reached,
    open: () => go(),
    wait: () => {
      hit();
      return released;
    },
  };
}

/** 按真实时间轮询（代理转发不产生事件，waitFor 等不到）。 */
async function poll(what: string, cond: () => boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Agent 进程里的一次模型请求：发给平台代理，带代理令牌。 */
async function callModel(sess: FakeClaudeSession): Promise<number> {
  const api = sess.params.modelApi!;
  const res = await fetch(`${api.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": api.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
  });
  await res.arrayBuffer();
  return res.status;
}

/** 启用内置 Claude 条目（API 密钥方式、经代理），上游指向本机的假服务。 */
async function enableClaudeLocal(sc: Scenario, fake: FakeClaudeRunner): Promise<void> {
  await sc.putSecret(ANTHROPIC_SECRET, ANTHROPIC_KEY);
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl, secretName: ANTHROPIC_SECRET, useProxy: true } } });
  await untilAll(sc, fake, "Claude 条目可用", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
}

/**
 * Dot 派一个 Claude Agent、你批准，等它开出会话、第一轮跑起来。不用 spawnClaude：它要等假 runner 的脚本跑完，
 * 这里的脚本停在闸门上等测试推进。
 */
async function spawnHeld(sc: Scenario, fake: FakeClaudeRunner): Promise<{ agentId: string; turnId: string }> {
  const workspaceId = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  const spawn = await sc.dotTool<SpawnResult>("agent_spawn", { title: "看代码", brief: "看一下代码，完成后用 submit_report 汇报。", workspaceId, preset: "read_only", agent: "claude" });
  await sc.run("user", { type: "request.respond", payload: { requestId: spawn.approvalRequestId!, by: "user", optionId: "approve", text: null } });
  const sess = await fake.waitSession(spawn.agentId);
  await sc.waitFor("第一轮跑起来", () => sess.turns.length >= 1 && !!sc.get("agents", spawn.agentId).currentTurnId);
  return { agentId: spawn.agentId, turnId: sc.get("agents", spawn.agentId).currentTurnId! };
}

const spendOf = (sc: Scenario, turnId: string): AgentSpend | null => sc.get("agentTurns", turnId).spend ?? null;

test("场景 137：第一次读到用量就提交；5 秒内的合并到下一次；一轮结束提交 complete；旧 seq 被忽略", async () => {
  const g1 = gate();
  const g2 = gate();
  const status: number[] = [];
  const made = await claudeScenario({
    script: async (sess, turn) => {
      if (turn.index !== 0) return;
      status.push(await callModel(sess));
      await g1.wait();
      status.push(await callModel(sess));
      status.push(await callModel(sess));
      await g2.wait();
      await sess.submitReport({ summary: "看完了" });
      sess.endTurn("completed");
    },
  });
  s = made.sc;
  const sc = made.sc;
  const fake = made.fake;
  await enableClaudeLocal(sc, fake);
  const { agentId, turnId } = await spawnHeld(sc, fake);

  await g1.reached;
  // 代理转发了，上游收到的是真密钥，不是代理令牌。
  expect(status).toEqual([200]);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ url: "/v1/messages", key: ANTHROPIC_KEY });
  // 第一次：马上提交（seq 1，没结束）。
  await sc.waitFor("第一次提交", () => spendOf(sc, turnId)?.seq === 1);
  const first = spendOf(sc, turnId)!;
  expect(first).toMatchObject({ seq: 1, requests: 1, inputTokens: 100_000, outputTokens: 1000, model: "claude-sonnet-4-5", source: "proxy_estimate", complete: false });
  expect(first.costUsd).not.toBeNull();
  expect(first.costUsd!).toBeGreaterThan(0);
  expect(first.priceRef).toBe("catalog:anthropic/claude-sonnet-4-5");
  const c1 = first.costUsd!;

  // 再来两次：还在 5 秒里，先不提交。
  g1.open();
  await poll("后两次请求做完", () => status.length === 3 && seen.length === 3);
  await sc.settle();
  expect(spendOf(sc, turnId)!.seq).toBe(1);
  // 推过 5 秒：提交第二次，累计值（替换，不是加上去）。
  await sc.advance(5000);
  await sc.waitFor("第二次提交", () => spendOf(sc, turnId)?.seq === 2);
  const second = spendOf(sc, turnId)!;
  expect(second).toMatchObject({ seq: 2, requests: 3, inputTokens: 300_000, outputTokens: 3000, complete: false });
  expect(second.costUsd!).toBeCloseTo(3 * c1, 10);

  // 一轮结束：再提交一次，complete 为 true，总数不变。
  g2.open();
  await untilAll(sc, fake, "这一轮结束", () => sc.get("agentTurns", turnId).status === "completed" && spendOf(sc, turnId)?.complete === true);
  const done = spendOf(sc, turnId)!;
  expect(done).toMatchObject({ seq: 3, requests: 3, inputTokens: 300_000, complete: true });
  expect(done.costUsd!).toBeCloseTo(3 * c1, 10);
  const recorded = sc.events("agent.turn.updated").filter((e) => (e.payload as { id: string }).id === turnId).length;

  // 旧的 seq（重放、晚到的）：忽略，不改已记的。
  const stale = await sc.try(
    "runtime",
    { type: "agent.spend.record", payload: { agentId, turnId, spend: { ...first, seq: 2, requests: 99, costUsd: 99 } } },
    `${ids.spendRecord(turnId, 2)}:late`,
  );
  expect(stale.status).toBe("accepted");
  expect(spendOf(sc, turnId)).toEqual(done);
  // 同一编号再交一次（重启后重新提交）：总线去重。
  await sc.try("runtime", { type: "agent.spend.record", payload: { agentId, turnId, spend: done } }, ids.spendRecord(turnId, 3));
  expect(sc.events("agent.turn.updated").filter((e) => (e.payload as { id: string }).id === turnId).length).toBe(recorded);
  // 花费只算一次：成本接口按轮次的 spend 求和。
  expect(sc.get("agents", agentId).dotId).toBe(sc.dotId);
});

test("场景 137：平台进程崩溃：已提交的留着，这一轮 complete 为 false（没提交的最多 5 秒的用量丢了），重启不重复记", async () => {
  const g1 = gate();
  const made = await claudeScenario({
    script: async (sess, turn) => {
      if (turn.index !== 0) return;
      await callModel(sess);
      await callModel(sess);
      await g1.wait();
    },
  });
  s = made.sc;
  let sc = made.sc;
  const fake = made.fake;
  await enableClaudeLocal(sc, fake);
  const { turnId } = await spawnHeld(sc, fake);
  await g1.reached;
  await sc.waitFor("第一次提交", () => spendOf(sc, turnId)?.seq === 1);
  await sc.settle();
  // 第二次请求的用量还在代理内存里（5 秒内）。
  expect(spendOf(sc, turnId)).toMatchObject({ seq: 1, requests: 1, complete: false });
  const before = spendOf(sc, turnId)!;

  sc = await sc.restart({ crash: true, app: { createDrivers: { claude: fake.factory() }, runtimeBindings: { probeClaudeRuntime: fake.probeClaudeRuntime } } });
  s = sc;
  g1.open();
  await untilAll(sc, fake, "重启对账做完", () => sc.events("runtime.reconciled").length > 0);
  await sc.advance(10_000);
  // 这一轮按中断收尾；已记的那份原样留着，complete 为 false，不拿 Agent 自报的补。
  expect(["interrupted", "failed"]).toContain(sc.get("agentTurns", turnId).status);
  expect(spendOf(sc, turnId)).toEqual(before);
});
