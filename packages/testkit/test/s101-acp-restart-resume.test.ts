// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 101（m4-spec 12.5；4.3、6.2，第 15 节第 9 条，第 16 节第 9 题）：平台重启。
// 能恢复的 ACP 智能体（假 dsh，sessionCapabilities.resume）：下一轮在新进程里用 session/resume 接上 OpenDots 记的会话，
// cwd 不变，汇报服务带这一代新的令牌（旧令牌不再认）。
// 不能恢复的假智能体（本地命令的 ACP 条目，没有 resume 也没有 loadSession）：开新会话，开头附平台写的接续说明
// （原来的任务简报、最近一次汇报、工作区改动都还在），不调模型。
import { afterEach, expect, test } from "vitest";
import { checkReportServer } from "@opendots/adapter-acp";
import { FakeAcp, type Scenario } from "../src/index.ts";
import {
  acpApp,
  acpScenario,
  addLocalAcp,
  alive,
  bearerOf,
  enableDsh,
  fullAccessDot,
  processesOf,
  reach,
  spawnApproved,
  worktree,
} from "./m4-acp-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 每一轮都回一句话、交一份汇报；第几轮按 prompt 的先后数（跨进程）。 */
function reportingFake(capabilities?: Record<string, unknown>): FakeAcp {
  let n = 0;
  const agentOpts = capabilities ? { capabilities } : {};
  const fake: FakeAcp = new FakeAcp({
    agent: (ctx) => ({
      ...agentOpts,
      prompt: async (t) => {
        n += 1;
        await t.chunk(`第 ${n} 轮的回复`, `m${n}`);
        await fake.submitReport(ctx.spec.agentId!, { status: "done", summary: `第 ${n} 轮做完了` });
        return "end_turn";
      },
    }),
    ...(capabilities ? { probe: { agent: { capabilities } } } : {}),
  });
  return fake;
}

test("场景 101：平台重启后，dsh 的 Agent 在新进程里用 session/resume 接上原来的会话，汇报服务带新令牌，旧令牌作废", async () => {
  const fake = reportingFake();
  s = await acpScenario(fake);
  let sc = s;
  await enableDsh(sc);
  const wsId = await worktree(sc, "restart");
  const { agentId } = await spawnApproved(sc, {
    title: "查一遍",
    brief: "把仓库看一遍。完成后用 submit_report 汇报。",
    workspaceId: wsId,
    preset: "workspace_write",
    agent: "deepseek-harness",
  });
  await reach(sc, "第一轮跑完", () => sc.get("agents", agentId).status === "completed");
  const before = sc.get("agents", agentId);
  const sessionId = before.nativeThreadId!;
  expect(sessionId).toBeTruthy();
  const first = processesOf(fake, agentId)[0]!;
  const oldMcp = fake.reportServer(agentId)!;
  const oldToken = bearerOf(oldMcp);
  const oldProxyToken = first.spec.env.DEEPSEEK_API_KEY!;
  expect(sc.app.proxyTokens.lookup(oldProxyToken)).not.toBeNull();

  // 正常重启：旧进程整棵停掉。
  sc = await sc.restart({ app: acpApp(fake) });
  s = sc;
  expect(alive(first.real.pid!)).toBe(false);
  expect(first.child.isExited).toBe(true);
  // 重启后 Agent 还是"做完了"，会话编号还在（以 OpenDots 记的为准），只是当前没有会话加载着。
  expect(sc.get("agents", agentId)).toMatchObject({ status: "completed", nativeThreadId: sessionId, sessionLoaded: false });
  // 代理令牌只在内存里（m4-spec 第 13 节）：新服务里旧令牌查不到。
  expect(sc.app.proxyTokens.lookup(oldProxyToken)).toBeNull();

  // 你发一条消息：新一代进程，session/resume 接上原来的会话，cwd 不变；没开新会话，也没有接续说明。
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "再看一遍测试", mode: "queue", from: "user" } });
  await reach(sc, "重启后第二轮跑完", () => sc.find("agentTurns", { agentId }).length === 2 && sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);
  const procs = processesOf(fake, agentId);
  expect(procs).toHaveLength(2);
  const a2 = procs[1]!.agent;
  expect(a2.newSessions).toEqual([]);
  expect(a2.resumes.map((r) => [r.sessionId, r.cwd])).toEqual([[sessionId, sc.get("workspaces", wsId).path]]);
  expect(sc.get("agents", agentId).nativeThreadId).toBe(sessionId);
  expect(a2.prompts.map((p) => [p.sessionId, p.text])).toEqual([[sessionId, "【用户】再看一遍测试"]]);
  expect(a2.initializes).toHaveLength(1);

  // 汇报服务：恢复时重传，带这一代新的令牌；第二轮的汇报就是用它交上来的。
  const newMcp = fake.reportServer(agentId)!;
  const newToken = bearerOf(newMcp);
  expect(newToken).not.toBe(oldToken);
  const resumeServers = a2.resumes[0]!.mcpServers ?? [];
  expect(resumeServers).toHaveLength(1);
  const turns = sc.find("agentTurns", { agentId }).sort((x, y) => x.ordinal - y.ordinal);
  expect(turns.map((t) => [t.kind, t.status, t.report?.summary])).toEqual([
    ["brief", "completed", "第 1 轮做完了"],
    ["message", "completed", "第 2 轮做完了"],
  ]);
  // 旧令牌在新的汇报服务上不认，新令牌认。
  expect(await checkReportServer({ name: "opendots", url: newMcp.url, bearerToken: oldToken })).toMatchObject({ ok: false, reason: "unauthorized" });
  expect(await checkReportServer({ name: "opendots", url: newMcp.url, bearerToken: newToken })).toEqual({ ok: true });
  // 模型代理也是这一代新的令牌，绑在这一代上。
  const newProxyToken = procs[1]!.spec.env.DEEPSEEK_API_KEY!;
  expect(newProxyToken).not.toBe(oldProxyToken);
  expect(sc.app.proxyTokens.lookup(newProxyToken)).toMatchObject({ agentId, generation: sc.get("agents", agentId).generation });
  expect(sc.get("agents", agentId).generation).toBe(before.generation + 1);
  expect(sc.deliveries({ kind: "agent_report", agentId })).toHaveLength(2);
});

test("场景 101：平台重启后，不能恢复会话的假 ACP 智能体开新会话，开头附接续说明（原来的简报、最近一次汇报），不调模型", async () => {
  // 本地命令的 ACP 条目：能连 MCP，但既没有 resume 也没有 loadSession。
  const fake = reportingFake({ loadSession: false, mcpCapabilities: { http: true }, sessionCapabilities: {} });
  s = await acpScenario(fake);
  let sc = s;
  const rt = await addLocalAcp(sc, "fake-agent");
  expect(rt.status.state).toBe("ready");
  expect(rt.status.capabilities).toMatchObject({ sessions: { resumable: false }, reports: { supportsMcp: true } });
  await fullAccessDot(sc);
  const wsId = await worktree(sc, "handover");
  const brief = "把 README 补全。完成后用 submit_report 汇报。";
  const { agentId } = await spawnApproved(sc, { title: "补 README", brief, workspaceId: wsId, preset: "full_access", agent: "fake-agent" });
  await reach(sc, "第一轮跑完", () => sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);
  const oldSession = sc.get("agents", agentId).nativeThreadId!;
  expect(oldSession).toBeTruthy();
  expect(sc.get("agents", agentId).capabilities.sessions.resumable).toBe(false);
  const modelCallsBefore = sc.model.requests.length;

  sc = await sc.restart({ app: acpApp(fake) });
  s = sc;
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "再加一节安装说明", mode: "queue", from: "user" } });
  await reach(sc, "重启后第二轮跑完", () => sc.find("agentTurns", { agentId }).length === 2 && sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);

  // 新进程里开的是新会话（没试 resume / load），cwd 还是那个工作区。
  const procs = processesOf(fake, agentId);
  expect(procs).toHaveLength(2);
  const a2 = procs[1]!.agent;
  expect(a2.resumes).toEqual([]);
  expect(a2.loads).toEqual([]);
  expect(a2.newSessions).toHaveLength(1);
  expect(a2.newSessions[0]!.cwd).toBe(sc.get("workspaces", wsId).path);
  const newSession = sc.get("agents", agentId).nativeThreadId!;
  expect(newSession).not.toBe(oldSession);
  expect(a2.prompts.map((p) => p.sessionId)).toEqual([newSession]);

  // 开头的接续说明：平台写的固定文字、原来的任务简报、最近一次汇报，最后才是你的消息。
  const text = a2.prompts[0]!.text;
  const order = [
    "【平台的接续说明】原来的会话没法恢复，这是一个新会话。",
    "工作区里的改动都还在",
    `【原来的任务简报】\n${brief}`,
    "【你最近一次的汇报】\n状态：done\n做了什么：第 1 轮做完了",
    "【用户】再加一节安装说明",
  ].map((part) => {
    const at = text.indexOf(part);
    expect(at, `接续的 prompt 里没有：${part}\n实际：${text}`).toBeGreaterThanOrEqual(0);
    return at;
  });
  expect([...order].sort((x, y) => x - y)).toEqual(order);
  // 这一轮记下的输入就是这段接续说明加消息；接续说明是平台写的，没调模型。
  const turns = sc.find("agentTurns", { agentId }).sort((x, y) => x.ordinal - y.ordinal);
  expect(turns[1]!.input).toContain("【平台的接续说明】");
  expect(turns[1]!.input).toContain("【用户】再加一节安装说明");
  expect(turns.map((t) => [t.status, t.report?.summary])).toEqual([
    ["completed", "第 1 轮做完了"],
    ["completed", "第 2 轮做完了"],
  ]);
  expect(sc.model.requests.slice(modelCallsBefore).map((r) => JSON.stringify(r))).not.toContainEqual(expect.stringContaining("【平台的接续说明】"));
});
