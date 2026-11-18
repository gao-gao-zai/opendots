// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（并发和重启，第 15 节第 9 条）：Claude 的插话 runner 回 steered 只表示推进了 SDK 的队列（priority next），
// 模型还没看到；平台核心把它当成已送达，从待发列表里拿掉。平台在这时崩溃重启：会话按 CLI 的记录恢复，队列里的插话没了，
// 重启摘要里也不提它——Dot 不知道这条话没送到（中断时 runner 会发"随中断一起停下的插话"说明，崩溃时没有）。
import { afterEach, expect, test } from "vitest";
import type { Scenario } from "../src/index.ts";
import { claudeScenario, enableClaude, settleAll, spawnClaude, untilAll } from "./m4-claude-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const STEER = "顺便把 CHANGELOG 也更新一下";

test("Claude 插话推进队列、还没被模型处理时平台崩溃：重启摘要列出这条没送达的插话", async () => {
  // 第一轮开始跑一条命令后停住，由测试推进（插话要等当前工具结束才送达）。
  const made = await claudeScenario({
    script: (sess, turn) => {
      if (turn.index === 0) sess.command("npm test", "in_progress", null, "toolu_long");
    },
  });
  s = made.sc;
  let sc = made.sc;
  const fake = made.fake;
  await enableClaude(sc, fake);
  const { agentId, sess } = await spawnClaude(sc, fake, { title: "写说明" });
  const turnId = sc.get("agents", agentId).currentTurnId!;

  // Dot 插话：runner 有进行中的轮次，推进队列，回 steered；核心从待发列表里拿掉。
  await sc.dotTool("agent_send", { agentId, text: STEER, mode: "steer" });
  await sc.advance(400);
  await settleAll(sc, fake);
  expect(sess.steers.map((x) => x.text)).toEqual([expect.stringContaining(STEER)]);
  expect(sc.get("agents", agentId).outbox).toEqual([]);
  expect(sc.get("agentTurns", turnId).status).toBe("running");

  // 命令还在跑、插话还排在 SDK 的队列里，平台崩溃。
  sc = await sc.restart({ crash: true, app: { createDrivers: { claude: fake.factory() }, runtimeBindings: { probeClaudeRuntime: fake.probeClaudeRuntime } } });
  s = sc;
  await untilAll(sc, fake, "重启对账做完", () => sc.events("runtime.reconciled").length > 0);
  expect(sc.get("agents", agentId).status).toBe("interrupted");

  // Dot 收到的重启说明里应当写明这条插话没送达（和待发列表里的消息一样，m2-spec 5.8 第 6 步）。
  const notices = sc.deliveries({ kind: "platform_notice" }).map((d) => d.text);
  const restart = notices.filter((t) => t.startsWith("平台重启了"));
  expect(restart, `重启说明：${restart.join("\n---\n")}`).toEqual([expect.stringContaining(STEER)]);
});
