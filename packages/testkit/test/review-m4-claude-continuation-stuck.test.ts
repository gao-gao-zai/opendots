// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（并发和重启）：重新打开的 Claude Agent 开新会话（附接续说明）失败以后，下一次发消息
// 不该去"恢复"一个从来没建成的会话（编号是决策函数预先写进 nativeThreadId 的），而该再开新会话、附接续说明。
import { afterEach, expect, test } from "vitest";
import { CLAUDE_RUNTIME_ID } from "@opendots/contracts";
import { FakeClaudeRunner, Scenario } from "../src/index.ts";
import { enableClaude, settleAll, spawnClaude } from "./m4-claude-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

test("重新打开的 Claude Agent：开新会话失败后，下一条消息仍然开新会话，而不是恢复不存在的会话", async () => {
  /** 真建成过的 Claude 会话（真的 CLI 只认这些编号的 --resume）。 */
  const created = new Set<string>();
  let failNew = false;
  const fake = new FakeClaudeRunner({
    script: async (sess) => {
      sess.message("做完了");
      await sess.submitReport({ summary: "做完了" });
      sess.endTurn("completed");
    },
    openError: (sp) => {
      if (sp.resume) return created.has(sp.resume.nativeThreadId) ? null : `No conversation found with session ID: ${sp.resume.nativeThreadId}`;
      if (failNew) return "Claude CLI 没有起来：模拟的启动失败";
      if (sp.sessionId) created.add(sp.sessionId);
      return null;
    },
  });
  const sc = await Scenario.create({
    createDrivers: { claude: fake.factory() },
    app: { runtimeBindings: { probeClaudeRuntime: fake.probeClaudeRuntime } },
  });
  s = sc;
  await enableClaude(sc, fake);
  expect(sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state).toBe("ready");
  const { agentId } = await spawnClaude(sc, fake, { title: "写说明", preset: "read_only" });
  await settleAll(sc, fake);
  expect(sc.get("agents", agentId).status).toBe("completed");

  // 归档、重新打开：会话目录删了，nativeThreadId 清空（m4-spec 5.3、13.1）。
  await sc.run("user", { type: "agent.archive", payload: { agentId } });
  await settleAll(sc, fake);
  await sc.run("user", { type: "agent.reopen", payload: { agentId } });
  expect(sc.get("agents", agentId).nativeThreadId).toBeNull();

  // 发消息：开新会话（带接续说明），这次 CLI 起不来，重试用尽后 Agent 失败。
  failNew = true;
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "再检查一遍", mode: "queue", from: "user" } });
  for (let i = 0; i < 10 && sc.get("agents", agentId).status !== "failed"; i++) {
    await sc.advance(120_000);
    await settleAll(sc, fake);
  }
  const failed = sc.get("agents", agentId);
  expect(failed.status).toBe("failed");
  // 这个编号从来没建成会话，却已经记成了 nativeThreadId。
  const phantom = failed.nativeThreadId;
  expect(phantom).not.toBeNull();
  expect(created.has(phantom!)).toBe(false);

  // CLI 好了，你再发一条消息：应该开新会话、附接续说明，而不是去恢复 phantom。
  failNew = false;
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "好了，再试一次", mode: "queue", from: "user" } });
  for (let i = 0; i < 10 && !["completed", "failed"].includes(sc.get("agents", agentId).status); i++) {
    await sc.advance(120_000);
    await settleAll(sc, fake);
  }
  const types = (sc.app.db.raw.prepare("SELECT effect_type AS t FROM effects WHERE effect_type IN ('agent.start','agent.ensure_session') ORDER BY rowid").all() as { t: string }[]).map(
    (r) => r.t,
  );
  const a = sc.get("agents", agentId);
  expect(types[types.length - 1], `最后一次开会话的动作（全部：${types.join(", ")}；Agent ${a.status}：${a.failReason}）`).toBe("agent.start");
  expect(a.failReason ?? "").not.toContain("No conversation found");
  expect(a.status).toBe("completed");
});
