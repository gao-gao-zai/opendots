// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 编排覆盖显式使用无隔离假命令 runner；真实沙箱隔离由专用场景验证。
// 场景 16（9.4）：Agent 一轮结束没有调用 submit_report：平台追问一次，还是没有就投递"未汇报"（D-137）。
// 只读预设的 Agent 能正常调用 submit_report（D-159）。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildThreadStartParams } from "@opendots/adapter-codex";
import { AGENT_MCP_SERVER_NAME, type OpenSessionInput } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, lastToolResult, type FakeAgentSession } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

// ---------- 小工具 ----------

async function approveCheck(sc: Scenario, commandLine: string): Promise<void> {
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "test", commandLine } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
}

/** Dot 申请一个 worktree，按给定的预设派一个 Agent。 */
function scriptSpawn(sc: Scenario, shortName: string, preset: "read_only" | "workspace_write" = "workspace_write"): void {
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: preset === "read_only" ? "读代码" : "写说明",
          brief: preset === "read_only" ? "读一下仓库，交回摘要。" : "在仓库根目录加 NOTES.md。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset,
        }),
      ),
    fauxAssistantMessage("派出去了。"),
  );
}

function effectCount(sc: Scenario, type: string): number {
  return (sc.app.db.raw.prepare("SELECT COUNT(*) AS n FROM effects WHERE effect_type = ?").get(type) as { n: number }).n;
}

/** 用这个会话的令牌，直接问平台的 MCP 服务有哪些工具（4.7）。 */
async function listReportTools(input: OpenSessionInput) {
  const spec = input.mcpServers[0]!;
  const client = new Client({ name: "s16", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: { Authorization: `Bearer ${spec.bearerToken}` } } });
  await client.connect(transport);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close().catch(() => {});
  }
}

// ---------- 没汇报 → 追问一次 ----------

test("场景 16：一轮结束没有汇报，平台追问一次；追问后交了汇报，照常检查、投递", async () => {
  s = await Scenario.create({ mockWindowsCommands: true,
    script: async (sess, turn) => {
      if (turn.index === 0) {
        writeFileSync(join(sess.input.cwd, "NOTES.md"), "# 说明\n");
        sess.message("改好了。");
        sess.endTurn("completed"); // 忘了调 submit_report
        return;
      }
      await sess.submitReport({ status: "done", summary: "加了 NOTES.md", changes: "NOTES.md" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  await approveCheck(sc, (process.platform === "win32" ? "if (-not (Test-Path NOTES.md)) { exit 1 }" : "test -f NOTES.md"));
  scriptSpawn(sc, "followup");
  await sc.tell("加一份说明");
  await sc.until("Agent 交回汇报", () => sc.find("agents")[0]?.status === "completed");

  const agent = sc.one("agents");
  const sess = sc.codex.session(agent.id)!;
  // 追问在同一个会话里开新的一轮，内容是请它调用 submit_report（D-137 第 2 点）。
  expect(sess.turns).toHaveLength(2);
  expect(sess.turns[1]!.text).toContain("submit_report");
  expect(sc.codex.sessions).toHaveLength(1);
  expect(effectCount(sc, "agent.followup_report")).toBe(1);
  const turns = sc.find("agentTurns", { agentId: agent.id }).sort((a, b) => a.ordinal - b.ordinal);
  expect(turns.map((t) => t.kind)).toEqual(["brief", "followup"]);
  expect(turns[0]!.report).toBeNull();
  expect(turns[1]!.report?.summary).toBe("加了 NOTES.md");

  // 汇报以追问那一轮为准：照常跑检查、投递汇报，不投"未汇报"。
  const check = sc.one("checkRuns", { kind: "check", agentId: agent.id });
  expect(check.status).toBe("passed");
  expect(check.turnId).toBe(turns[1]!.id);
  expect(sc.deliveries({ kind: "agent_no_report" })).toEqual([]);
  const report = sc.one("deliveries", { kind: "agent_report", agentId: agent.id });
  expect(report.source).toBe("agent");
  expect(report.text).toContain("加了 NOTES.md");
  expect(sc.model.requests.map(allText).join("\n")).toContain("加了 NOTES.md");
});

test("场景 16：追问后还是没有汇报：投递\"未汇报\"，附上最后一条消息；只追问一次，不跑检查", async () => {
  s = await Scenario.create({ mockWindowsCommands: true,
    script: (sess, turn) => {
      sess.message(turn.index === 0 ? "我觉得做完了。" : "汇报就不写了，NOTES.md 已经在那里了。");
      sess.endTurn("completed");
    },
  });
  const sc = s;
  await approveCheck(sc, process.platform === "win32" ? "exit 0" : "true");
  scriptSpawn(sc, "noreport");
  await sc.tell("加一份说明");
  await sc.until("投递未汇报", () => sc.deliveries({ kind: "agent_no_report" }).length > 0);

  const agent = sc.one("agents");
  const sess = sc.codex.session(agent.id)!;
  expect(sess.turns).toHaveLength(2);
  expect(sess.turns[1]!.text).toContain("submit_report");
  expect(effectCount(sc, "agent.followup_report")).toBe(1);

  const noReport = sc.one("deliveries", { kind: "agent_no_report", agentId: agent.id });
  expect(noReport.source).not.toBe("user");
  expect(noReport.status).toBe("delivered");
  expect(noReport.text).toContain("submit_report");
  expect(noReport.text).toContain("汇报就不写了，NOTES.md 已经在那里了。");
  expect(sc.model.requests.map(allText).join("\n")).toContain("kind=agent_no_report");
  // 追问后仍没有汇报：跳过检查（4.8 第 3 步），也没有汇报投递。
  expect(sc.find("checkRuns", { kind: "check" })).toEqual([]);
  expect(sc.deliveries({ kind: "agent_report" })).toEqual([]);
  expect(sc.get("agents", agent.id).status).toBe("idle");

  // 不会一直追问下去。
  await sc.advance(30 * 60_000);
  expect(sess.turns).toHaveLength(2);
  expect(sc.find("agentTurns", { agentId: agent.id })).toHaveLength(2);
  expect(sc.deliveries({ kind: "agent_no_report" })).toHaveLength(1);
});

test("场景 16：一轮结束没汇报、但有存着的消息：不追问，直接发存着的消息（D-154 第 2 点）", async () => {
  s = await Scenario.create({ mockWindowsCommands: true,
    script: async (sess, turn) => {
      if (turn.index === 0) {
        sess.message("还在改。");
        return; // 这一轮由测试结束
      }
      await sess.submitReport({ status: "done", summary: "加上了 CHANGELOG" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  scriptSpawn(sc, "queued");
  await sc.tell("加一份说明");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running");
  const agent = sc.one("agents");
  const sess: FakeAgentSession = sc.codex.session(agent.id)!;

  await sc.run("user", { type: "agent.message.send", payload: { agentId: agent.id, text: "顺便加一份 CHANGELOG", mode: "queue", from: "user" } });
  await sc.settle();
  sess.endTurn("completed");
  await sc.until("Agent 交回汇报", () => sc.get("agents", agent.id).status === "completed");

  expect(sess.turns).toHaveLength(2);
  expect(sess.turns[1]!.text).toContain("顺便加一份 CHANGELOG");
  expect(sess.turns[1]!.text).not.toContain("这一轮你还没有调用 submit_report");
  expect(effectCount(sc, "agent.followup_report")).toBe(0);
  const turns = sc.find("agentTurns", { agentId: agent.id }).sort((a, b) => a.ordinal - b.ordinal);
  expect(turns.map((t) => t.kind)).toEqual(["brief", "message"]);
  // 第一轮没汇报、也没追问：不投"未汇报"（等下一轮结束再看）。
  expect(sc.deliveries({ kind: "agent_no_report" })).toEqual([]);
  expect(sc.one("deliveries", { kind: "agent_report", agentId: agent.id }).text).toContain("加上了 CHANGELOG");
});

// ---------- 只读预设也能汇报（D-159） ----------

test("场景 16：只读预设的 Agent 能正常调用 submit_report；只读的默认不跑项目检查", async () => {
  let tools: Awaited<ReturnType<typeof listReportTools>> = [];
  let submitResult = "";
  s = await Scenario.create({ mockWindowsCommands: true,
    script: async (sess) => {
      tools = await listReportTools(sess.input);
      sess.message("读完了。");
      submitResult = await sess.submitReport({ status: "done", summary: "仓库只有一个 README.md", changes: "" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  await approveCheck(sc, process.platform === "win32" ? "exit 0" : "true");
  scriptSpawn(sc, "reader", "read_only");
  await sc.tell("看看仓库里有什么");
  await sc.until("只读 Agent 交回汇报", () => sc.find("agents")[0]?.status === "completed");

  const agent = sc.one("agents");
  expect(agent.preset).toBe("read_only");
  const sess = sc.codex.session(agent.id)!;
  expect(sess.input.preset).toBe("read_only");

  // 只读预设下，平台照样注入自己的 MCP 服务；汇报被接受、记在这一轮上，没有追问。
  expect(sess.input.mcpServers.map((m) => m.name)).toEqual([AGENT_MCP_SERVER_NAME]);
  expect(submitResult).not.toBe("");
  expect(sess.turns).toHaveLength(1);
  const turn = sc.one("agentTurns", { agentId: agent.id });
  expect(turn.report?.summary).toBe("仓库只有一个 README.md");
  const report = sc.one("deliveries", { kind: "agent_report", agentId: agent.id });
  expect(report.source).toBe("agent");
  expect(report.text).toContain("仓库只有一个 README.md");
  expect(sc.deliveries({ kind: "agent_no_report" })).toEqual([]);
  // 只读预设的 Agent 默认不跑项目检查（4.8 第 4 步、D-158）。
  expect(sc.find("checkRuns", { kind: "check" })).toEqual([]);

  // 执行器的 MCP 通道只负责汇报。只有入口路径进入本机线程，手册正文按需读取。
  const skill = /(".*?SKILL\.md")/u.exec(sess.input.developerInstructions)?.[1];
  expect(skill).toBeDefined();
  expect(readFileSync(JSON.parse(skill!), "utf8")).toContain("name: opendots-config");
  expect(sess.input.developerInstructions).not.toContain("budget.totalDailyUsd");
  expect(tools.map(t => t.name).sort()).toEqual(["submit_report"]);
  for (const tool of tools) expect(tool.annotations).toMatchObject({ destructiveHint: false, openWorldHint: false });

  // 平台交给适配器的这份会话配置，经真实的 Codex 线程配置生成后：审批策略 never（只读），
  // 平台的 MCP 工具免审批，审批人是 user（D-159）——这样 Codex 不会拒绝 submit_report。
  const params = buildThreadStartParams(sess.input) as Record<string, unknown> & { config: Record<string, unknown> };
  expect(params.approvalPolicy).toBe("never");
  expect(params.approvalsReviewer).toBe("user");
  const mcp = params.config.mcp_servers as Record<string, Record<string, unknown>>;
  expect(mcp[AGENT_MCP_SERVER_NAME]?.default_tools_approval_mode).toBe("approve");
  expect(mcp[AGENT_MCP_SERVER_NAME]?.url).toBe(sess.input.mcpServers[0]!.url);
});
