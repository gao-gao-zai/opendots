// SPDX-License-Identifier: GPL-3.0-or-later
// 假 Claude runner，真实事件、SQLite、启动对账和记账服务。没有模型请求。
import { CLAUDE_RUNTIME_ID } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import type { Scenario } from "../src/index.ts";
import { ANTHROPIC_KEY, ANTHROPIC_SECRET, claudeScenario, settleAll, spawnClaude, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";

let current: Scenario | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

async function running(useProxy = false) {
  const { sc, fake } = await claudeScenario();
  current = sc;
  await sc.putSecret(ANTHROPIC_SECRET, ANTHROPIC_KEY);
  await sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: ANTHROPIC_SECRET, useProxy } },
  });
  await untilAll(sc, fake, "假 Claude 可用", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
  const { agentId, sess } = await spawnClaude(sc, fake, { title: "写说明", preset: "read_only" });
  const restart = async (old: Scenario) => {
    await old.advance(1000);
    const next = await old.restart({ crash: true, app: { createDrivers: { claude: fake.factory() }, runtimeBindings: { probeClaudeRuntime: fake.probeClaudeRuntime } } });
    current = next;
    await settleAll(next, fake);
    return next;
  };
  return { sc, fake, agentId, sess, restart };
}

test("第二轮中途崩溃：只补本轮差额，重复重启不重复计费，重新打开的 Claude 从零累计", async () => {
  const { sc, fake, agentId, sess, restart } = await running();
  const first = sess.turns[0]!.turnId;
  sess.usage({ costUsd: 0.25 });
  await sess.submitReport({ summary: "第一轮完成" });
  sess.endTurn();
  await settleAll(sc, fake);
  expect(sc.get("agentTurns", first).spend).toMatchObject({ source: "agent_reported", costUsd: 0.25, complete: true });

  const again = async (app: Scenario) => {
    await app.run("user", { type: "agent.message.send", payload: { agentId, text: "继续", mode: "queue", from: "user" } });
    await untilAll(app, fake, "下一轮已启动", () => app.get("agents", agentId).status === "running");
    return app.get("agents", agentId).currentTurnId!;
  };
  const second = await again(sc);
  sess.usage({ costUsd: 0.375 });
  sess.usage({ costUsd: 0.5 });
  await settleAll(sc, fake);
  expect(sc.get("agentTurns", second)).toMatchObject({ spend: null, reportedCost: { startUsd: 0.25, lastUsd: 0.5 } });
  const next = await restart(sc);
  const expected = { status: "interrupted", spend: { source: "agent_reported", seq: 1, costUsd: 0.25, complete: false } };
  expect(next.get("agentTurns", second)).toMatchObject(expected);
  expect(next.get("agentTurns", second).reportedCost).toBeUndefined();
  const twice = await restart(next);
  expect(twice.get("agentTurns", second)).toMatchObject(expected);
  expect(twice.app.store.sum("agentTurns", "spend.costUsd", { agentId })).toBe(0.5);
  const third = await again(twice);
  const reopened = fake.session(agentId)!;
  expect(reopened).not.toBe(sess);
  reopened.usage({ costUsd: 0.75 });
  await reopened.submitReport({ summary: "第三轮完成" });
  reopened.endTurn();
  await settleAll(twice, fake);
  expect(twice.get("agentTurns", third).spend?.costUsd).toBe(0.75);
});

test("终态已落盘但记账命令尚未提交：按各轮自己的终值补记，下一轮读数不串账", async () => {
  const { sc, fake, agentId, sess, restart } = await running();
  await sc.app.spend.stop({ crash: true });
  const first = sess.turns[0]!.turnId;
  sess.usage({ costUsd: 0.125 });
  await sess.submitReport({ summary: "已完成" });
  sess.endTurn();
  await settleAll(sc, fake);
  expect(sc.get("agentTurns", first)).toMatchObject({ status: "completed", spend: null });
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "继续", mode: "queue", from: "user" } });
  await settleAll(sc, fake);
  const second = sess.turns[1]!.turnId;
  // 两笔单独看都低于上限，合在一起才超。重启会释放第一名 Agent 占用的名额。
  await sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, budget: { daily: { kind: "usd", usd: 0.6 } } } });
  const waiting = await sc.dotTool<SpawnResult>("agent_spawn", {
    title: "排队等待", brief: "等名额空出来后看一下项目", agent: "claude", preset: "read_only",
    workspaceId: sc.find("workspaces", { kind: "project_root" })[0]!.id,
  });
  await sc.run("user", { type: "request.respond", payload: { requestId: waiting.approvalRequestId!, by: "user", optionId: "approve" } });
  expect(sc.get("agents", waiting.agentId)).toMatchObject({ status: "queued", queuedReason: "concurrency" });
  sess.usage({ costUsd: 0.625 });
  await settleAll(sc, fake);
  const next = await restart(sc);
  expect(next.get("agentTurns", first).spend?.costUsd).toBe(0.125);
  expect(next.get("agentTurns", second).spend?.costUsd).toBe(0.5);
  expect(next.get("agents", waiting.agentId)).toMatchObject({ status: "queued", queuedReason: "cost_cap", currentTurnId: null });
  expect(next.find("agentTurns", { agentId: waiting.agentId })).toHaveLength(0);
  expect(fake.session(waiting.agentId)).toBeNull();
});

test.each([false, true])("重启不推算没有读数的轮次，也不拿自报补代理的用量（useProxy=%s）", async (useProxy) => {
  const { sc, fake, sess, restart } = await running(useProxy);
  const turnId = sess.turns[0]!.turnId;
  if (useProxy) sess.usage({ costUsd: 99 });
  await settleAll(sc, fake);
  const next = await restart(sc);
  expect(next.get("agentTurns", turnId)).toMatchObject({ status: "interrupted", spend: null });
});
