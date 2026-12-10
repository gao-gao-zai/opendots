// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 23（9.4）：恢复会话（额度续跑、重启后续跑）后，密钥过滤、MCP 注入和沙箱都还在（D-162、4.4、4.6、4.7）。
// FakeCodex 代替了适配器，所以这里断言平台交给适配器的 OpenSessionInput；再用真实适配器的线程配置构造函数
// （buildThreadStartParams / buildThreadResumeParams，纯函数，不起 Codex）核对这份输入在 thread/resume 里会变成什么。
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { ENV_EXCLUDE, buildThreadResumeParams, buildThreadStartParams } from "@opendots/adapter-codex";
import { AGENT_MCP_SERVER_NAME, type AgentEvent, type OpenSessionInput } from "@opendots/contracts";
import { agentTmpDir } from "../../server/src/runtime/tmp.ts";
import { ManualClock, Scenario, fauxAssistantMessage, fauxToolCall, testHostEnv, type FakeAgentSession, type ScenarioOptions, type TurnScript } from "../src/index.ts";
import { processTestHome } from "../src/test-home.ts";

const MIN = 60_000;
const SECRET = "sk-test-should-never-reach-agent-0123456789";
const GH_SECRET = "ghp_test_should_never_reach_agent_987654";
const PROXY = "http://127.0.0.1:3128";

/** 平台自己的环境里带着密钥和代理设置（D-134、D-162 第 4 点）。 */
const HOST_ENV: Record<string, string> = {
  // 临时的主目录（Windows 同时给 USERPROFILE），拒绝读取清单按它算。
  ...testHostEnv(processTestHome()),
  FOO_API_KEY: SECRET,
  GITHUB_TOKEN: GH_SECRET,
  OPENAI_API_KEY: SECRET,
  HTTP_PROXY: PROXY,
  HTTPS_PROXY: PROXY,
  NO_PROXY: "localhost,127.0.0.1",
};

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

function rootWs(sc: Scenario): string {
  return sc.find("workspaces", { kind: "project_root" })[0]!.id;
}

function at(clock: ManualClock, deltaMs: number): string {
  return new Date(clock.peekMs() + deltaMs).toISOString();
}

/**
 * 模拟崩溃后对同一个数据目录重新启动。和 Scenario.restart 一样，只是把 app 选项（这里是 hostEnv）也带过去：
 * Scenario.restart 不转发 app 选项，重启后的平台会换成默认的环境。
 */
async function crashRestart(sc: Scenario, script: TurnScript, extra: Pick<ScenarioOptions, "fakeCodex"> = {}): Promise<Scenario> {
  await sc.app.stop({ crash: true });
  (sc as unknown as { closed: boolean }).closed = true;
  const next = await Scenario.create({ dataDir: sc.dataDir, repo: sc.repo, model: sc.model, clock: sc.clock!, script, app: { hostEnv: HOST_ENV }, ...extra });
  next.ownsRoot = sc.ownsRoot;
  sc.ownsRoot = false;
  return next;
}

/** 你让 Dot 派一个联网、工作区可写的 Agent，你在收件箱批准（D-135）。 */
async function spawnNetworkAgent(sc: Scenario, title: string): Promise<string> {
  await sc.settle();
  sc.model.script(
    fauxAssistantMessage(
      fauxToolCall("agent_spawn", {
        title,
        brief: `${title}。完成后用 submit_report 汇报。`,
        workspaceId: rootWs(sc),
        preset: "workspace_write",
        network: true,
      }),
    ),
    fauxAssistantMessage(`已经申请派出「${title}」，等你批准。`),
  );
  await sc.tell(`派一个能联网的 Agent 去${title}`);
  await sc.settle();
  const a = sc.find("agents", { title })[0];
  if (!a) throw new Error(`Dot 没有派出「${title}」：${sc.recentEvents(20)}`);
  const req = sc.find("requests", { kind: "spawn_approval", status: "pending", agentId: a.id })[0];
  if (!req) throw new Error("没有派活批准请求");
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
  await sc.settle();
  return a.id;
}

/** 按这个 Agent 的第几轮（跨会话、跨重启累计，从 0 数）分派。 */
function byTurn(plan: (sess: FakeAgentSession, n: number) => Promise<void> | void): TurnScript {
  const counts = new Map<string, number>();
  return async (sess) => {
    const id = sess.input.agentId;
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    await plan(sess, n);
  };
}

function limitSnapshot(resetsAt: string): AgentEvent {
  return { type: "account.updated", usedPercent: 100, resetsAt, reached: true, raw: null };
}

function failOnLimit(sess: FakeAgentSession): void {
  sess.endTurn("failed", { kind: "usage_limit", message: "You've hit your usage limit." });
}

async function finishWithReport(sess: FakeAgentSession, summary: string): Promise<void> {
  sess.message(summary);
  await sess.submitReport({ status: "done", summary });
  sess.endTurn("completed");
}

function sessionsOf(sc: Scenario, agentId: string): FakeAgentSession[] {
  return sc.codex.sessions.filter((x) => x.input.agentId === agentId);
}

/** 一份会话输入里该有的保护：密钥过滤、拒绝读取、汇报要求、MCP 注入、预设（D-134、D-162）。 */
function expectHardened(input: OpenSessionInput, sc: Scenario): void {
  // 沙箱预设和联网开关
  expect(input.preset).toBe("workspace_write");
  expect(input.network).toBe(true);
  // 密钥过滤：只补代理设置，平台环境里的密钥一个都不带（D-134 第 1 点、D-162 第 4 点）
  expect(input.env).toEqual({
    ...(process.platform === "win32" ? { PSExecutionPolicyPreference: "Bypass" } : {}),
    HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY, NO_PROXY: "localhost,127.0.0.1",
  });
  expect(JSON.stringify(input)).not.toContain(SECRET);
  expect(JSON.stringify(input)).not.toContain(GH_SECRET);
  // 拒绝读取（D-134 第 3 点）：主密钥的新位置（数据目录外面）总是挡住；数据目录里的旧位置已经搬走、不存在，就不列进来
  const home = HOST_ENV.HOME!;
  expect(input.denyRead).toEqual(
    expect.arrayContaining([join(home, ".ssh"), join(home, ".codex", "auth.json"), join(sc.dataDir, "opendots.db"), sc.app.paths.masterKeyFile]),
  );
  expect(input.denyRead).not.toContain(join(sc.dataDir, "master.key"));
  // 平台附加的汇报要求走 developerInstructions（D-162 第 2 点）
  expect(input.developerInstructions).toContain("submit_report");
  // 私有临时目录：每代都是同一个（D-170）
  expect(input.tmpDir).toBe(agentTmpDir(join(sc.dataDir, "tmp"), process.platform, input.agentId, "workspace_write"));
  // MCP 注入（4.7）
  expect(input.mcpServers).toHaveLength(1);
  // 里程碑 5 起新会话的汇报服务叫 opendots_agent（m5-spec 5.10 第 1 点）
  expect(input.mcpServers[0]!.name).toBe(AGENT_MCP_SERVER_NAME);
  expect(input.mcpServers[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(input.mcpServers[0]!.bearerToken).toMatch(/^[0-9a-f]{64}$/);
}

/** 真实适配器会为这份输入发出的 thread/resume 参数：配置照样全部重发（D-162 第 1 点）。 */
function expectResumeParamsHardened(input: OpenSessionInput): void {
  expect(input.resume).not.toBeNull();
  const p = buildThreadResumeParams(input, input.resume!.nativeThreadId);
  expect(p.threadId).toBe(input.resume!.nativeThreadId);
  expect(p.approvalPolicy).toBe("on-request");
  expect(p.approvalsReviewer).toBe("user");
  expect(p.developerInstructions).toBe(input.developerInstructions);
  expect((p as { baseInstructions?: unknown }).baseInstructions ?? null).toBeNull();
  // 权限配置不能和 sandbox 参数同时用（4.4）
  expect((p as { sandbox?: unknown }).sandbox ?? null).toBeNull();
  const config = p.config as Record<string, any>;
  expect(config.shell_environment_policy).toEqual({
    inherit: "core",
    ignore_default_excludes: false,
    exclude: [...ENV_EXCLUDE],
    set: { ...input.env, ...(input.tmpDir ? { TMPDIR: input.tmpDir } : {}) },
  });
  expect(config.mcp_servers).toEqual({
    [AGENT_MCP_SERVER_NAME]: { url: input.mcpServers[0]!.url, http_headers: { Authorization: `Bearer ${input.mcpServers[0]!.bearerToken}` }, default_tools_approval_mode: "approve" },
  });
  // 权限配置名每个会话现生成（m7-spec 8.4）
  const name = config.default_permissions as string;
  expect(name).toMatch(/^opendots_[0-9a-f]{32}$/);
  expect(Object.keys(config.permissions)).toEqual([name]);
  expect(config.permissions[name].extends).toBe(":workspace");
  expect(config.permissions[name].network).toEqual({ enabled: true });
  for (const path of input.denyRead) expect(config.permissions[name].filesystem[path]).toBe("deny");
  // Windows 不使用 POSIX 私有临时目录；各平台仍核对完整的线程权限配置。
  if (process.platform === "win32") {
    expect(input.tmpDir).toBeNull();
    expect(config.permissions[name].filesystem[":slash_tmp"]).toBeUndefined();
  } else expect(config.permissions[name].filesystem[":slash_tmp"]).toBe("read");
}

/** 去掉每代都会变的部分（令牌、代次、恢复编号，重启后还有 MCP 端口），剩下的应该和第一次开会话时一模一样。 */
function stable(input: OpenSessionInput, opts: { ignoreMcpUrl?: boolean } = {}) {
  return {
    ...input,
    // 权限配置名每次开线程现生成（m7-spec 8.4），比较时固定下来
    permissionProfile: "opendots_fixed",
    generation: 0,
    resume: null,
    mcpServers: input.mcpServers.map((m) => ({ ...m, bearerToken: "<token>", url: opts.ignoreMcpUrl ? "<url>" : m.url })),
  };
}

function startConfig(input: OpenSessionInput, opts: { ignoreMcpUrl?: boolean } = {}) {
  return buildThreadStartParams(stable(input, opts));
}

function resumeConfig(input: OpenSessionInput, opts: { ignoreMcpUrl?: boolean } = {}) {
  const { threadId: _t, excludeTurns: _e, ...rest } = buildThreadResumeParams(stable(input, opts), "x");
  return rest;
}

test("场景 23：额度续跑恢复会话后，密钥过滤、MCP 注入和沙箱都还在", async () => {
  const clock = new ManualClock();
  s = await Scenario.create({
    clock,
    app: { hostEnv: HOST_ENV },
    script: byTurn(async (sess, n) => {
      if (n === 0) {
        sess.emit(limitSnapshot(at(clock, 60 * MIN)));
        return failOnLimit(sess);
      }
      await finishWithReport(sess, "续跑后做完了");
    }),
  });
  const sc = s;
  const a = await spawnNetworkAgent(sc, "联网修复");
  await sc.until("Agent 受限", () => sc.get("agents", a).status === "limited");
  const first = sessionsOf(sc, a)[0]!;
  expect(first.input.resume).toBeNull();
  expectHardened(first.input, sc);

  // 进程空闲 10 分钟后关闭；到恢复时间，先 thread/resume 再续跑（4.9、5.5）。
  await sc.advance(10 * MIN);
  await sc.advance(MIN);
  await sc.until("进程已关闭", () => sc.get("agents", a).sessionLoaded === false);
  await sc.advance(50 * MIN);
  await sc.until("续跑完", () => sc.get("agents", a).status === "completed");

  const all = sessionsOf(sc, a);
  expect(all).toHaveLength(2);
  const resumed = all[1]!;
  expect(resumed.input.resume).toEqual({ nativeThreadId: first.nativeThreadId });
  expect(resumed.input.generation).toBeGreaterThan(first.input.generation);
  expectHardened(resumed.input, sc);
  expectResumeParamsHardened(resumed.input);
  // 和第一次开会话时下发的配置完全一样，只有令牌换了（每代进程一个新令牌，4.7）。
  expect(stable(resumed.input)).toEqual(stable(first.input));
  expect(resumeConfig(resumed.input)).toEqual(startConfig(first.input));
  expect(resumed.input.mcpServers[0]!.bearerToken).not.toBe(first.input.mcpServers[0]!.bearerToken);

  // MCP 真的注入了：续跑的这一轮通过新令牌交回了汇报；旧令牌已经作废。
  const resumeTurn = sc.find("agentTurns", { agentId: a, kind: "limit_resume" });
  expect(resumeTurn).toHaveLength(1);
  expect(resumeTurn[0]!.report?.summary).toBe("续跑后做完了");
  await expect(first.submitReport({ summary: "旧进程的汇报" })).rejects.toThrow();
});

test("场景 23：受限期间崩溃重启、之后到时间续跑：恢复的会话里保护照样都在", async () => {
  const clock = new ManualClock();
  const script = byTurn(async (sess, n) => {
    if (n === 0) {
      sess.emit(limitSnapshot(at(clock, 60 * MIN)));
      return failOnLimit(sess);
    }
    await finishWithReport(sess, "重启后续跑做完了");
  });
  s = await Scenario.create({ clock, app: { hostEnv: HOST_ENV }, script });
  const a = await spawnNetworkAgent(s, "联网修复");
  await s.until("Agent 受限", () => s!.get("agents", a).status === "limited");
  const first = sessionsOf(s, a)[0]!;
  const firstInput = first.input;

  await s.advance(5 * MIN);
  s = await crashRestart(s, script);
  const sc = s;
  expect(sc.get("agents", a).status).toBe("limited");
  await sc.advance(56 * MIN);
  await sc.until("续跑完", () => sc.get("agents", a).status === "completed");

  const all = sessionsOf(sc, a);
  expect(all).toHaveLength(1);
  const resumed = all[0]!;
  expect(resumed.input.resume).toEqual({ nativeThreadId: first.nativeThreadId });
  expectHardened(resumed.input, sc);
  expectResumeParamsHardened(resumed.input);
  // 重启后 MCP 服务换了端口，其余配置和第一次完全一样。
  expect(stable(resumed.input, { ignoreMcpUrl: true })).toEqual(stable(firstInput, { ignoreMcpUrl: true }));
  expect(resumeConfig(resumed.input, { ignoreMcpUrl: true })).toEqual(startConfig(firstInput, { ignoreMcpUrl: true }));
  expect(sc.find("agentTurns", { agentId: a, kind: "limit_resume" })[0]!.report?.summary).toBe("重启后续跑做完了");
});

test("场景 23：重启后你发消息续跑：先 thread/resume，密钥过滤、MCP 注入和沙箱都还在", async () => {
  const script = byTurn(async (sess, n) => {
    await finishWithReport(sess, n === 0 ? "第一轮做完了" : "重启后接着做完了");
  });
  s = await Scenario.create({ app: { hostEnv: HOST_ENV }, script });
  const a = await spawnNetworkAgent(s, "联网修复");
  await s.until("第一轮做完", () => s!.get("agents", a).status === "completed");
  const first = sessionsOf(s, a)[0]!;
  const firstInput = first.input;
  expectHardened(firstInput, s);

  s = await crashRestart(s, script);
  const sc = s;
  expect(sc.get("agents", a).sessionLoaded).toBe(false);
  await sc.run("user", { type: "agent.message.send", payload: { agentId: a, text: "再检查一遍依赖", mode: "queue", from: "user" } });
  await sc.until("重启后的一轮做完", () => sc.get("agents", a).status === "completed" && sc.find("agentTurns", { agentId: a }).length === 2);

  const resumed = sessionsOf(sc, a)[0]!;
  expect(resumed.input.resume).toEqual({ nativeThreadId: first.nativeThreadId });
  expect(resumed.turns[0]!.text).toContain("再检查一遍依赖");
  expectHardened(resumed.input, sc);
  expectResumeParamsHardened(resumed.input);
  expect(stable(resumed.input, { ignoreMcpUrl: true })).toEqual(stable(firstInput, { ignoreMcpUrl: true }));
  expect(resumeConfig(resumed.input, { ignoreMcpUrl: true })).toEqual(startConfig(firstInput, { ignoreMcpUrl: true }));
  const turns = sc.find("agentTurns", { agentId: a }).sort((x, y) => x.ordinal - y.ordinal);
  expect(turns[1]!.report?.summary).toBe("重启后接着做完了");
});

test("场景 23：恢复会话时也核对沙箱：响应里的沙箱和预期不一致，就关闭会话，Agent 转为 failed", async () => {
  const script = byTurn((sess) => finishWithReport(sess, "做完了"));
  s = await Scenario.create({ app: { hostEnv: HOST_ENV }, script });
  const a = await spawnNetworkAgent(s, "联网修复");
  await s.until("第一轮做完", () => s!.get("agents", a).status === "completed");

  // 重启后恢复会话时，Codex 回报的沙箱和预期不一致（比如被悄悄降成 readOnly，D-162、D-165）。
  s = await crashRestart(s, script, { fakeCodex: { sandboxMismatch: (input) => input.resume !== null } });
  const sc = s;
  await sc.run("user", { type: "agent.message.send", payload: { agentId: a, text: "再跑一次", mode: "queue", from: "user" } });
  await sc.until("Agent 转为 failed", () => sc.get("agents", a).status === "failed");
  const resumed = sessionsOf(sc, a)[0]!;
  expect(resumed.input.resume).not.toBeNull();
  expectHardened(resumed.input, sc);
  // 关闭会话：进程被结束，原因是"配置核对失败"（4.4）。
  await sc.until("进程被结束", () => sc.find("processes", { agentId: a, generation: resumed.input.generation }).every((p) => p.status === "exited"));
  const procs = sc.find("processes", { agentId: a, generation: resumed.input.generation });
  expect(procs.length).toBeGreaterThan(0);
  expect(procs.map((p) => p.terminateReason)).toContain("config_mismatch");
  expect(sc.get("agents", a).sessionLoaded).toBe(false);
  expect(resumed.turns).toHaveLength(0);
  // 投递给 Dot。
  expect(sc.deliveries({ kind: "agent_error", agentId: a }).length).toBeGreaterThan(0);
});
