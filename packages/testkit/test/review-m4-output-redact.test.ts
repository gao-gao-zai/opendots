// SPDX-License-Identifier: GPL-3.0-or-later
// 审查（安全）：外部智能体的流式输出（D-145：只走内存和 SSE）不脱敏。Claude Agent 打出自己的环境变量时，
// 代理令牌入库前被替换了，但同一段文字原样经 OutputFeed 推给网页的 SSE（sse.ts 直接 JSON.stringify(chunk)）。
import { afterEach, expect, test } from "vitest";
import type { FakeClaudeRunner, Scenario } from "../src/index.ts";
import { claudeScenario, enableClaude, settleAll, spawnClaude } from "./m4-claude-helpers.ts";

let sc: Scenario | null = null;
afterEach(async () => {
  await sc?.close();
  sc = null;
});

test("Claude Agent 打出的代理令牌：入库前脱敏，但流式输出（SSE）里是原文", async () => {
  let fake: FakeClaudeRunner;
  ({ sc, fake } = await claudeScenario());
  await enableClaude(sc, fake);
  const chunks: string[] = [];
  sc.app.output.subscribeOutput((c) => chunks.push(c.chunk));
  const { sess, agentId } = await spawnClaude(sc, fake, { title: "打印环境变量", preset: "workspace_write" });
  const token = sess.params.modelApi?.token ?? "";
  expect(token.length).toBeGreaterThan(20);
  // Agent 跑了 env，回复里带出了令牌（真的 Claude 跑 `env`、`echo $ANTHROPIC_API_KEY` 都会这样）
  sess.message(`ANTHROPIC_API_KEY=${token}`);
  await settleAll(sc, fake);
  const items = [...sc.find("items", { agentId }).map((i) => JSON.stringify(i)), ...sc.events().map((e) => JSON.stringify(e))];
  // 入库的已经脱敏（第 15 节第 17 条）
  expect(items.some((s) => s.includes(token))).toBe(false);
  // 推给网页的流式输出也不该有令牌原文
  expect(chunks.some((c) => c.includes(token))).toBe(false);
});
