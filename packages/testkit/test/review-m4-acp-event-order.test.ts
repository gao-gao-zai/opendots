// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（并发和重启，第 15 节第 8 条）：ACP 的 session/update 按到达顺序处理，同一个 Agent 的事件顺序和原生顺序一致。
// 命令输出超过 8 KB 时，supervisor 先把输出写进文件再提交 agent.event.ingest；后面的事件不等它，先入库。
import { afterEach, expect, test } from "vitest";
import { FakeAcp, type Scenario } from "../src/index.ts";
import { acpScenario, enableDsh, reach, spawnApproved, worktree } from "./m4-acp-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

test("长输出的命令之后到的回复和轮次结束，入库顺序仍按原生顺序", async () => {
  const big = `${"x".repeat(100)}\n`.repeat(200); // 约 20 KB，超过 8 KB 的内联上限
  const fake = new FakeAcp({
    agent: (ctx) => ({
      prompt: async (t) => {
        // 一条 tool_call 直接带着完成状态和长输出到达（智能体没先报 in_progress）。
        await t.toolCall("tc-bash", "bash", { rawInput: { command: "cat big.log" }, status: "completed", content: [{ type: "content", content: { type: "text", text: big } }] });
        await t.chunk("看完了。", "msg-after");
        await fake.submitReport(ctx.spec.agentId!, { status: "done", summary: "看完了" });
        return "end_turn";
      },
    }),
  });
  s = await acpScenario(fake);
  const sc = s;
  await enableDsh(sc);
  const wsId = await worktree(sc, "order");
  const spawned = await spawnApproved(sc, { title: "看日志", brief: "看 big.log。", workspaceId: wsId, preset: "workspace_write", agent: "deepseek-harness" });
  const agentId = spawned.agentId;
  await reach(sc, "Agent 跑完这一轮", () => sc.get("agents", agentId).status === "completed");

  // 原生顺序：user_message → command（完成，带长输出）→ assistant_message → turn.terminal。
  const items = sc.find("items", { agentId }).sort((x, y) => x.ordinal - y.ordinal);
  expect(items.map((i) => i.type)).toEqual(["user_message", "command", "assistant_message"]);
  const cmd = items.find((i) => i.type === "command")!;
  expect(cmd.outputFile).not.toBeNull();

  // 入库顺序：agent.event.ingest 的命令编号是 cmd:ing:<agent>:<代次>:<原生序号>，按事件序号取第一次出现的顺序，应当单调递增。
  const rows = sc.app.db.raw
    .prepare("SELECT command_id AS c, event_type AS t FROM events WHERE command_id LIKE ? ORDER BY sequence")
    .all(`cmd:ing:${agentId}:%`) as { c: string; t: string }[];
  const seen: number[] = [];
  const trace: string[] = [];
  for (const r of rows) {
    const seq = Number(r.c.slice(r.c.lastIndexOf(":") + 1));
    if (!seen.includes(seq)) {
      seen.push(seq);
      trace.push(`#${seq}:${r.t}`);
    }
  }
  expect(seen, `入库顺序：${trace.join(" ")}`).toEqual([...seen].sort((a, b) => a - b));
  // 时间线：长输出的命令完成之前，回复不该已经入库（回复的条目更新时间不早于命令的）。
  const msg = items.find((i) => i.type === "assistant_message")!;
  expect(cmd.updatedAt <= msg.updatedAt, `命令 ${cmd.updatedAt}，回复 ${msg.updatedAt}`).toBe(true);
});
