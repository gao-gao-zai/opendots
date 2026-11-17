// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 90（m4-spec 12.5；4.2～4.5、4.8、6.1、9.2、第 15 节第 1、3、5、6 条）：派一个 ACP Agent（假 dsh），跑一轮，
// 用 MCP 交汇报，检查点提交。
// 真的 adapter-acp 经平台的进程管理器起一个真子进程，ACP 消息走内存里的假 dsh（FakeAcp）；汇报照样连真的 MCP 服务。
// 核对：启用条目附带检测、派活要你批准、开会话的参数（启动目录、DSH_HOME、代理令牌而不是真密钥、档位、模型）、
// 事件按到达顺序入库、汇报和检查点提交走的是和 Codex 一样的收尾流程。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { FakeAcp, git, type Scenario } from "../src/index.ts";
import { DEEPSEEK_SECRET, DSH, acpScenario, enableDsh, reach, spawnApproved, stateDirOf, worktree } from "./m4-acp-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

test("场景 90：派 dsh 的 Agent，跑一轮：工具调用、回复、用量按到达顺序入库，用 MCP 交汇报，检查点提交", async () => {
  // 假 dsh 的一轮：在工作区里写文件、跑一条 bash、回两段话、报用量，然后用这一代的令牌经 MCP 交汇报。
  const fake = new FakeAcp({
    agent: (ctx) => ({
      prompt: async (t) => {
        const cwd = fake.store.sessions.get(t.sessionId)!.cwd;
        await t.chunk("我先看看", "msg-1", "thought");
        await t.toolCall("tc-bash", "bash", { rawInput: { command: "ls -la" } });
        await t.toolUpdate("tc-bash", { status: "completed", content: [{ type: "content", content: { type: "text", text: "README.md" } }] });
        writeFileSync(join(cwd, "NOTES.md"), "# 说明\n假 dsh 写的。\n");
        await t.toolCall("tc-write", "write", { rawInput: { path: "NOTES.md", content: "# 说明\n" } });
        await t.toolUpdate("tc-write", { status: "completed" });
        await t.chunk("写好了 ", "msg-2");
        await t.chunk("NOTES.md。", "msg-2");
        await t.usage(12_345, 128_000);
        await fake.submitReport(ctx.spec.agentId!, { status: "done", summary: "加了 NOTES.md", changes: "NOTES.md" });
        return "end_turn";
      },
    }),
  });
  s = await acpScenario(fake);
  const sc = s;

  // 启用 dsh：存好密钥、选上它；启用附带一次检测（假检测进程：dsh --version 加一个一次性会话读模型列表）。
  const rt = await enableDsh(sc);
  expect(rt.status).toMatchObject({ state: "ready", version: "0.2.2-rc.1", versionMessage: null, supportedLevels: ["read_only", "workspace_write", "full_access"] });
  expect(rt.status.models).toEqual(["DeepSeek-V4-Flash", "DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro"]);
  expect(rt.status.capabilities).toMatchObject({ turns: { steering: "none" }, sessions: { resumable: true }, reports: { supportsMcp: true } });

  const wsId = await worktree(sc, "notes");
  const spawned = await spawnApproved(sc, {
    title: "写说明",
    brief: "在仓库根目录加 NOTES.md。完成后用 submit_report 汇报。",
    workspaceId: wsId,
    preset: "workspace_write",
    model: "DeepSeek-V4-Pro",
    agent: "deepseek-harness",
    changeScope: ["NOTES.md"],
  });
  // 派活结果写明用的是哪个条目；dsh 关不住网、挡不住读文件，所以要你批准（m4-spec 3.5）。
  expect(spawned).toMatchObject({ status: "queued", queuedReason: "spawn_approval", agent: "deepseek-harness" });
  const approval = sc.get("requests", spawned.approvalRequestId!);
  expect(approval.kind).toBe("spawn_approval");
  expect(approval.title).toContain("deepseek-harness 关不住网，也挡不住读文件");
  expect(approval.data).toMatchObject({ runtimeId: DSH, runtimeKind: "acp", effectiveNetwork: true });

  const agentId = spawned.agentId;
  await reach(sc, "Agent 跑完这一轮", () => sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);

  // Agent 上抄了条目当时的能力、实际的档位和联网（dsh 关不住网：effectiveNetwork 一定是 true，第 15 节第 5 条）。
  const agent = sc.get("agents", agentId);
  expect(agent).toMatchObject({ runtimeId: DSH, driver: "acp", preset: "workspace_write", levelRequested: null, network: false, effectiveNetwork: true });
  expect(agent.capabilities).toEqual(rt.status.capabilities);
  expect(agent.stateDir).toMatch(/^[0-9a-f]{12}$/);

  // 进程：经平台的进程管理器起，登记成这个 Agent 的进程；启动目录是 Agent 自己的空目录，不是工作区（m4-spec 4.2）。
  const proc = fake.process(agentId)!;
  const dir = stateDirOf(sc, agentId);
  const ws = sc.get("workspaces", wsId);
  expect(proc.spec.cwd).toBe(join(dir, "launch"));
  expect(proc.spec.args).toEqual(["--profile", "acp", "--patch", join(dir, "home", "opendots-patch.yml")]);
  expect(sc.one("processes", { ownerKind: "agent", agentId }).pid).toBe(proc.real.pid);
  // 环境变量：DSH_HOME 指到这个 Agent 的 home；模型接口走本机代理，拿到的是这一代的令牌，不是真密钥（第 15 节第 1 条）。
  const env = proc.spec.env;
  expect(env).toMatchObject({ DSH_HOME: join(dir, "home"), DSH_AGENTS_HOME: join(dir, "home"), DSH_PERMISSION_MODE: "workspace-write", DSH_TELEMETRY_DISABLED: "1" });
  expect(env.TMPDIR).toBeUndefined();
  expect(env.DEEPSEEK_BASE_URL).toBe(sc.app.modelProxy.baseUrl(DSH));
  expect(sc.app.proxyTokens.lookup(env.DEEPSEEK_API_KEY!)).toMatchObject({ agentId, generation: agent.generation, runtimeId: DSH });
  expect(JSON.stringify([proc.spec.env, proc.spec.args, proc.spec.command])).not.toContain(DEEPSEEK_SECRET);
  for (const k of Object.keys(env)) expect(k).not.toMatch(/^(OPENDOTS_|ANTHROPIC_|OPENAI_)/);
  // 平台的要求写进 $DSH_HOME/AGENTS.md（m4-spec 4.4）：交汇报用 submit_report。
  expect(readFileSync(join(dir, "home", "AGENTS.md"), "utf8")).toContain("submit_report");
  expect(readFileSync(join(dir, "home", "opendots-patch.yml"), "utf8")).toContain("policy: ask");

  // 会话：工作区经 session/new 的 cwd 传；汇报服务带这一代的令牌；模型按显示名换成 dsh 的值。
  const a = proc.agent;
  expect(a.newSessions).toHaveLength(1);
  expect(a.newSessions[0]!.cwd).toBe(ws.path);
  expect(fake.reportServer(agentId)).toEqual({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\//), headers: { Authorization: expect.stringMatching(/^Bearer \S+$/) } });
  expect(a.setConfigs).toEqual([{ configId: "model", value: '{"model":"deepseek-v4-pro"}' }]);
  expect(agent.nativeThreadId).toBe(fake.store.sessions.keys().next().value);
  // 发给 dsh 的就是任务简报（支持 MCP：不附"按格式写最后一条回复"的要求）。
  expect(a.prompts.map((p) => p.text)).toEqual(["在仓库根目录加 NOTES.md。完成后用 submit_report 汇报。"]);

  // 这一轮：工具调用按 dsh 的工具名映射（bash → 命令，write → 改文件），同一 messageId 的分片聚成一条回复。
  const turn = sc.one("agentTurns", { agentId });
  expect(turn).toMatchObject({ status: "completed", endKind: "normal", lastAgentMessage: "写好了 NOTES.md。" });
  const items = sc.find("items", { agentId }).sort((x, y) => x.ordinal - y.ordinal);
  expect(items.map((i) => [i.type, i.status])).toEqual([
    ["user_message", "completed"],
    ["reasoning", "completed"],
    ["command", "completed"],
    ["file_change", "completed"],
    ["assistant_message", "completed"],
  ]);
  expect(items[2]).toMatchObject({ command: "ls -la", outputTail: "README.md" });
  expect(items[3]!.files?.map((f) => f.path)).toEqual(["NOTES.md"]);
  for (const it of items) expect(it.id.startsWith(`itm:acp:${agentId}:`)).toBe(true);
  expect(agent.usage).toEqual({ contextTokens: 12_345, totalTokens: null, window: 128_000, isEstimate: true });

  // 汇报经 MCP 交回；检查点提交和 Codex 一样（OpenDots-Turn 标记），改动范围检查通过。
  expect(turn.report).toMatchObject({ status: "done", summary: "加了 NOTES.md", changes: "NOTES.md" });
  expect(turn.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(git(ws.path, "rev-parse", "HEAD")).toBe(turn.checkpointCommit);
  expect(git(ws.path, "log", "-1", "--format=%B")).toContain(`OpenDots-Turn: ${turn.id}`);
  expect(git(ws.path, "show", "--name-only", "--format=", "HEAD")).toContain("NOTES.md");
  expect(git(ws.path, "status", "--porcelain")).toBe("");
  expect(turn.scope?.outOfScope).toEqual([]);

  // Dot 收到汇报（来源是 agent），项目目录本身没被动过。
  const report = sc.deliveries({ kind: "agent_report", agentId });
  expect(report).toHaveLength(1);
  expect(report[0]!.source).toBe("agent");
  expect(report[0]!.text).toContain("加了 NOTES.md");
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
  // 一轮结束后进程还留着（空闲），会话没关。
  expect(proc.child.isExited).toBe(false);
  expect(a.closes).toEqual([]);
});
