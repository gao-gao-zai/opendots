// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 103（m4-spec 12.5；6.2，D-40、D-137）：不支持 MCP 的假 ACP 智能体，用"按格式写最后一条回复"交汇报；格式不对时自动追问。
// 本地命令的 ACP 条目，智能体声明不支持 HTTP 的 MCP：开会话不带汇报服务；任务简报末尾附汇报要求，
// 开发者指令里"调用 submit_report"那一行换成"在最后一条回复里交回汇报"（没有 systemPrompt 能力：附在第一条 prompt 后面）。
// 平台从最后一条回复里解析【汇报】段；解析不出（没有这一段、状态认不出）就追问一次，还是没有就告诉 Dot 没汇报。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { FakeAcp, git, type FakeAcpAgentOptions, type Scenario } from "../src/index.ts";
import { acpScenario, addLocalAcp, fullAccessDot, processesOf, reach, spawnApproved, worktree } from "./m4-acp-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 不支持 MCP、不能恢复会话的智能体能力（检测和真正开会话时一样）。 */
const NO_MCP = { loadSession: false, mcpCapabilities: { http: false, sse: false }, sessionCapabilities: {} };

/** 建一个不支持 MCP 的本地 ACP 条目、一个 worktree，派一个完全访问的 Agent，等它停下来。 */
type Prompt = NonNullable<FakeAcpAgentOptions["prompt"]>;

async function setup(prompt: (t: Parameters<Prompt>[0], fake: FakeAcp) => ReturnType<Prompt>): Promise<{ sc: Scenario; fake: FakeAcp; agentId: string; wsPath: string; brief: string }> {
  const fake: FakeAcp = new FakeAcp({ agent: { capabilities: NO_MCP, prompt: (t) => prompt(t, fake) }, probe: { agent: { capabilities: NO_MCP } } });
  s = await acpScenario(fake);
  const sc = s;
  const rt = await addLocalAcp(sc, "plain-agent");
  expect(rt.status.state).toBe("ready");
  expect(rt.status.capabilities).toMatchObject({ reports: { supportsMcp: false }, sessions: { resumable: false } });
  await fullAccessDot(sc);
  const wsId = await worktree(sc, "byreply");
  const brief = "在仓库根目录加 NOTES.md。";
  const { agentId } = await spawnApproved(sc, { title: "加说明", brief, workspaceId: wsId, preset: "full_access", agent: "plain-agent" });
  await reach(sc, "Agent 停下来", () => {
    const st = sc.get("agents", agentId).status;
    return st === "completed" || st === "idle" || st === "failed";
  });
  expect(fake.errors).toEqual([]);
  return { sc, fake, agentId, wsPath: sc.get("workspaces", wsId).path, brief };
}

test("场景 103：不支持 MCP 的 ACP 智能体：简报附汇报格式；第一次写的汇报状态认不出，平台自动追问一次，追问后按格式交回，Dot 收到汇报", async () => {
  const replies = [
    "改好了。\n\n【汇报】\n状态：差不多了\n做了什么：加了 NOTES.md",
    "好的。\n【汇报】\n状态：完成\n做了什么：加了 NOTES.md，\n写了项目说明\n改动在哪里：NOTES.md\n遗留问题：无\n需要别人决定的事：无",
  ];
  const { sc, fake, agentId, wsPath, brief } = await setup(async (t, fake) => {
    if (t.index === 0) {
      // 第一轮：真的改了文件，最后一条回复里的汇报状态写成了"差不多了"（认不出）。
      writeFileSync(join(fake.store.sessions.get(t.sessionId)!.cwd, "NOTES.md"), "# 说明\n");
      await t.toolCall("tc-write", "edit", { kind: "edit", rawInput: { path: "NOTES.md" } });
      await t.toolUpdate("tc-write", { status: "completed" });
    }
    await t.chunk(replies[t.index] ?? "（多出来的一轮）", `m${t.index}`);
    return "end_turn";
  });
  const agent = sc.get("agents", agentId);
  expect(agent.status).toBe("completed");
  expect(agent.capabilities.reports.supportsMcp).toBe(false);

  // 开会话不带汇报服务（智能体不支持），自然也没有 submit_report 可用。
  const a = processesOf(fake, agentId)[0]!.agent;
  expect(a.newSessions).toHaveLength(1);
  expect(a.newSessions[0]!.mcpServers).toEqual([]);
  expect(fake.reportServer(agentId)).toBeNull();

  // 第一条 prompt：任务简报、汇报格式要求、开发者指令（"在最后一条回复里交回汇报"，不提 submit_report）。
  const firstPrompt = a.prompts[0]!.text;
  expect(firstPrompt.startsWith(`${brief}\n\n【汇报要求】这里没有 submit_report 工具。`)).toBe(true);
  expect(firstPrompt).toContain("【汇报】\n状态：完成 / 部分完成 / 受阻 / 失败（四选一）\n做了什么：……\n改动在哪里：……\n遗留问题：……\n需要别人决定的事：……");
  expect(firstPrompt).toContain("每一轮工作结束前，必须按任务简报末尾写的格式，在最后一条回复里交回汇报（【汇报】开头）");
  expect(firstPrompt).not.toContain("调用 MCP 服务");

  // 两轮：简报这一轮没解析出汇报，平台追问；追问这一轮按格式交回。同一个会话，没开新会话。
  const turns = sc.find("agentTurns", { agentId }).sort((x, y) => x.ordinal - y.ordinal);
  expect(turns.map((t) => [t.kind, t.status, t.endKind])).toEqual([
    ["brief", "completed", "normal"],
    ["followup", "completed", "normal"],
  ]);
  expect(turns[0]!.report).toBeNull();
  expect(turns[0]!.lastAgentMessage).toBe(replies[0]);
  expect(turns[1]!.input).toBe(
    "这一轮你还没有按格式交回汇报。请现在回复一段以【汇报】开头的汇报，各字段一行一个：状态（完成、部分完成、受阻、失败四选一）、做了什么、改动在哪里、遗留问题、需要别人决定的事。不要再做别的改动。",
  );
  expect(a.prompts.map((p) => p.text)).toEqual([firstPrompt, turns[1]!.input]);
  expect(new Set(a.prompts.map((p) => p.sessionId)).size).toBe(1);
  // 追问的回复解析成汇报：状态"完成"换成 done，字段的值可以续到下一行。
  expect(turns[1]!.report).toEqual({ status: "done", summary: "加了 NOTES.md，\n写了项目说明", changes: "NOTES.md", openIssues: "无", decisionsNeeded: "无" });

  // 改动照样有检查点提交（第一轮改的文件）。
  expect(turns[0]!.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(git(wsPath, "show", "--name-only", "--format=", turns[0]!.checkpointCommit!)).toContain("NOTES.md");
  expect(readFileSync(join(wsPath, "NOTES.md"), "utf8")).toBe("# 说明\n");

  // Dot 收到一份汇报（来源 agent），没有"没汇报"的通知。
  const reports = sc.deliveries({ kind: "agent_report", agentId });
  expect(reports).toHaveLength(1);
  expect(reports[0]!.source).toBe("agent");
  expect(reports[0]!.text).toContain("状态：done\n做了什么：加了 NOTES.md，\n写了项目说明");
  expect(sc.deliveries({ kind: "agent_no_report", agentId })).toEqual([]);
});

test("场景 103：不支持 MCP 的 ACP 智能体追问后还是没按格式交回汇报：只追问一次，Dot 收到\"没有按格式交回汇报\"，Agent 回到空闲", async () => {
  const replies = ["做完了，NOTES.md 加好了。", "我已经做完了，没什么好汇报的。"];
  const { sc, fake, agentId } = await setup(async (t) => {
    await t.chunk(replies[t.index] ?? "（多出来的一轮）", `m${t.index}`);
    return "end_turn";
  });
  // 只追问一次：两轮，第二轮是追问；之后没有第三轮。
  const turns = sc.find("agentTurns", { agentId }).sort((x, y) => x.ordinal - y.ordinal);
  expect(turns.map((t) => [t.kind, t.status, t.report])).toEqual([
    ["brief", "completed", null],
    ["followup", "completed", null],
  ]);
  expect(processesOf(fake, agentId)[0]!.agent.prompts).toHaveLength(2);
  expect(sc.get("agents", agentId).status).toBe("idle");

  // Dot 收到平台的通知：这一轮没有按格式交回汇报（追问后仍然没有），附 Agent 最后一条消息。
  expect(sc.deliveries({ kind: "agent_report", agentId })).toEqual([]);
  const none = sc.deliveries({ kind: "agent_no_report", agentId });
  expect(none).toHaveLength(1);
  expect(none[0]!.source).toBe("platform");
  expect(none[0]!.text).toContain("这一轮没有按格式交回汇报（追问后仍然没有汇报）");
  expect(none[0]!.text).not.toContain("submit_report");
  expect(none[0]!.text).toContain(`Agent 最后一条消息：\n${replies[1]}`);
});
