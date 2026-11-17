// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 93（m4-spec 12.5）：派一个 Claude Agent（假 runner），插话在当前工具结束后送达。
// 走的是真的核心、后台、adapter-claude：Dot 用工具集第 4 版的 agent_spawn 选 claude，你批准派活（3.5），
// 插话照能力 steering=after_tools 送进当前这一轮（6.2），不打断正在跑的命令（5.8：priority "next"，不用 "now"）。
import { CLAUDE_RUNTIME_ID } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import type { Scenario } from "../src/index.ts";
import { ANTHROPIC_KEY, claudeItemId, claudeScenario, enableClaude, settleAll, spawnClaude, untilAll } from "./m4-claude-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const TEST_TOOL = "toolu_npm_test";
const STEER = "顺便把 lint 也跑一下";

test("场景 93：Claude Agent 正在跑命令时 Dot 插话：插话进当前这一轮、不打断命令，命令结束后才处理", async () => {
  // 第一轮：说一句话，开始跑 npm test，停在命令进行中，由测试推进。
  const made = await claudeScenario({
    script: (sess, turn) => {
      if (turn.index !== 0) return;
      sess.message("先跑一遍测试");
      sess.command("npm test", "in_progress", null, TEST_TOOL);
    },
  });
  s = made.sc;
  const { sc, fake } = made;
  await enableClaude(sc, fake);

  const { spawn, agentId, sess } = await spawnClaude(sc, fake, { title: "修测试" });
  // 派活结果写明用的是哪个外部智能体；Claude 的派活要你批准（m4-spec 3.5），批准前在排队。
  expect(spawn.agent).toBe("claude");
  expect(spawn.status).toBe("queued");
  expect(spawn.queuedReason).toBe("spawn_approval");
  const agent = sc.get("agents", agentId);
  expect(agent.runtimeId).toBe(CLAUDE_RUNTIME_ID);
  expect(agent.driver).toBe("claude");
  expect(agent.capabilities.turns.steering).toBe("after_tools");
  expect(agent.status).toBe("running");
  // 进程经真的进程管理器起，命令行是 runner 的入口（假的那个），session.open 带着核心预先生成的会话编号（5.4）。
  expect(fake.spawns).toHaveLength(1);
  expect(sess.params.sessionId).toBe(agent.nativeThreadId);
  // 真密钥只交给代理：runner 的环境变量和 session.open 的参数里只有代理的地址和令牌（第 15 节第 1 条）。
  expect(sess.params.modelApi?.baseUrl).toBe(sc.app.modelProxy.baseUrl(CLAUDE_RUNTIME_ID));
  expect(JSON.stringify(sess.params)).not.toContain(ANTHROPIC_KEY);
  expect(JSON.stringify(fake.spawns[0])).not.toContain(ANTHROPIC_KEY);
  expect(sess.turns).toHaveLength(1);
  const turnId = agent.currentTurnId!;
  expect(sess.turns[0]!.turnId).toBe(turnId);
  // turn.start 推入的 user 消息用核心给的 uuid，它就是 nativeTurnId（5.8）。
  expect(sc.get("agentTurns", turnId).nativeTurnId).toBe(sess.turns[0]!.uuid);
  // 命令还在跑：核心这边是进行中的命令条目。
  expect(sc.get("items", claudeItemId(agentId, TEST_TOOL))).toMatchObject({ type: "command", status: "in_progress", turnId });

  // Dot 插话：能中途插话的智能体照常插话，结果写"会在当前工具结束后送达"（6.2）。
  const sent = await sc.dotTool<{ status: string; queued: boolean; note?: string }>("agent_send", { agentId, text: STEER, mode: "steer" });
  expect(sent.note).toBe("会在当前工具结束后送达");
  expect(sent.queued).toBe(true);
  // 合并窗口（300 毫秒）还没过：在待发列表里，还没发给 runner。
  expect(sess.steers).toHaveLength(0);
  expect(sc.get("agents", agentId).outbox.map((m) => m.mode)).toEqual(["steer"]);

  await sc.advance(400);
  await settleAll(sc, fake);
  // 插话送进当前这一轮（turn.steer 带着这一轮的编号），runner 回 steered；不开新一轮，也没有中断。
  expect(sess.steers).toHaveLength(1);
  expect(sess.steers[0]!.turnId).toBe(turnId);
  expect(sess.steers[0]!.text).toContain(STEER);
  expect(sess.steers[0]!.uuid).not.toBe(sess.turns[0]!.uuid);
  expect(sess.turns).toHaveLength(1);
  expect(sess.interrupts).toEqual([]);
  expect(sc.get("agents", agentId).outbox).toEqual([]);
  expect(sc.get("agents", agentId).status).toBe("running");
  // 插话的 user 消息记进这一轮；正在跑的命令没有被打断，仍是进行中。
  const steerItem = sc.get("items", claudeItemId(agentId, `user-${sess.steers[0]!.uuid}`));
  expect(steerItem).toMatchObject({ type: "user_message", turnId });
  expect(steerItem.text).toContain(STEER);
  expect(sc.get("items", claudeItemId(agentId, TEST_TOOL)).status).toBe("in_progress");

  // 命令跑完，CLI 才把插话交给模型：接着跑 lint、回复、交汇报、结束这一轮（一轮里处理完）。
  sess.command("npm test", "completed", "全部通过\n", TEST_TOOL);
  sess.command("npm run lint", "completed", "没有问题\n", "toolu_lint");
  sess.message("测试和 lint 都过了");
  await sess.submitReport({ status: "done", summary: "测试和 lint 都过了" });
  sess.endTurn("completed");
  await untilAll(sc, fake, "这一轮收尾完", () => sc.get("agents", agentId).status === "completed");

  // 核心只看到一轮，正常结束，汇报交给了 Dot 一次。
  const turns = sc.find("agentTurns", { agentId });
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ id: turnId, status: "completed", endKind: "normal" });
  expect(turns[0]!.report?.summary).toBe("测试和 lint 都过了");
  expect(sc.deliveries({ kind: "agent_report", agentId })).toHaveLength(1);

  // 时间线的先后：npm test 在插话之前开始、正常跑完（退出码 0）；插话之后才有 lint。
  const ordinal = (nativeId: string) => sc.get("items", claudeItemId(agentId, nativeId)).ordinal;
  const tool = sc.get("items", claudeItemId(agentId, TEST_TOOL));
  expect(tool).toMatchObject({ status: "completed", exitCode: 0 });
  expect(ordinal(TEST_TOOL)).toBeLessThan(steerItem.ordinal);
  expect(steerItem.ordinal).toBeLessThan(ordinal("toolu_lint"));
  // 这个 Agent 的所有条目（简报、命令、插话、回复）都记在这一轮上。
  expect(sc.find("items", { agentId }).map((i) => i.turnId)).toEqual(sc.find("items", { agentId }).map(() => turnId));
  expect(fake.errors).toEqual([]);
});
