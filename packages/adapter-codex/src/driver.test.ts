// SPDX-License-Identifier: GPL-3.0-or-later
// 打开会话失败的几种情况，转录直接写在这里（正常打开见 replay/replay.test.ts）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentSession, OpenSessionInput } from "@opendots/contracts";
import { CodexOpenError, createCodexDriver, sessionEnv, type CodexDriverDeps } from "./driver.ts";
import { createReplay } from "./replay/player.ts";
import { LoginGeneration } from "./login-generation.ts";
import type { JsonRpcConnection } from "./jsonrpc.ts";
import type { TranscriptEntry } from "./replay/transcript.ts";

const INPUT: OpenSessionInput = {
  agentId: "ag_1",
  generation: 1,
  cwd: "C:\\work",
  model: null,
  reasoningEffort: null,
  preset: "workspace_write",
  network: false,
  env: {},
  denyRead: [],
  developerInstructions: "",
  mcpServers: [],
  resume: null,
};

const init: TranscriptEntry[] = [
  { type: "expect_outbound", frame: { id: "$id:init", method: "initialize", params: "$any" } },
  { type: "emit_inbound", frame: { id: "$id:init", result: { userAgent: "codex/0.169.0" } } },
  { type: "expect_outbound", frame: { method: "initialized" } },
];

function manualTimers() {
  const pending: (() => void)[] = [];
  return {
    timers: {
      setTimeout: ((fn: () => void) => (pending.push(fn), pending.length)) as unknown as typeof setTimeout,
      clearTimeout: ((id: number) => void (pending[id - 1] = () => {})) as unknown as typeof clearTimeout,
    },
    fire: () => pending.splice(0).forEach((f) => f()),
  };
}

function driverFor(entries: TranscriptEntry[], over: Partial<CodexDriverDeps> = {}) {
  const { player, processManager } = createReplay(entries);
  const t = manualTimers();
  const driver = createCodexDriver({
    machine: { kind: "local" },
    processManager,
    codexBinary: "codex.exe",
    codexHome: null,
    platform: "linux",
    windowsSandbox: null,
    baseEnv: { PATH: "C:\\bin" },
    timers: t.timers,
    permissionProfileName: () => "opendots",
    ...over,
  });
  return { player, driver, timers: t };
}

describe("app-server 的环境变量", () => {
  it("工作区可写且有私有临时目录时 TMPDIR 指向它（D-170，:tmpdir 由它决定）；其他情况沿用平台环境", () => {
    const deps = { baseEnv: { PATH: "/bin", TMPDIR: "/tmp" }, codexHome: null };
    expect(sessionEnv(deps, { preset: "workspace_write", tmpDir: "/d/tmp/agents/ag_1" }).TMPDIR).toBe("/d/tmp/agents/ag_1");
    expect(sessionEnv(deps, { preset: "workspace_write", tmpDir: null }).TMPDIR).toBe("/tmp");
    expect(sessionEnv(deps, { preset: "read_only", tmpDir: "/d/tmp/agents/ag_1" }).TMPDIR).toBe("/tmp");
    expect(deps.baseEnv.TMPDIR).toBe("/tmp");
  });
});

describe("打开会话失败", () => {
  it("拒绝读取盖住只读 Agent 的工作目录（m7-spec 8.4）：不悄悄去掉，起进程之前就报打开失败，点名条目", async () => {
    const { player, driver } = driverFor([], { platform: "linux" });
    const opened = driver.openSession({ ...INPUT, preset: "read_only", cwd: "/home/u/.claude/proj", denyRead: ["/home/u/.claude"] });
    await expect(opened).rejects.toBeInstanceOf(CodexOpenError);
    await expect(opened).rejects.toThrow(/拒绝读取的 \/home\/u\/\.claude 包含了只读的工作目录/);
    expect(player.spawned).toEqual([]);
    // 工作区可写时条目正好等于工作目录也一样
    await expect(driver.openSession({ ...INPUT, cwd: "/w", denyRead: ["/w"] })).rejects.toThrow(/正好是可写的工作目录/);
    expect(player.spawned).toEqual([]);
  });

  it("Windows 上没选沙箱实现：不启动进程", async () => {
    const { player, driver } = driverFor([], { platform: "win32" });
    await expect(driver.openSession(INPUT)).rejects.toBeInstanceOf(CodexOpenError);
    expect(player.spawned).toEqual([]);
  });

  it("Windows 沙箱实现每次 openSession 时重新取：启动时还没探测完，探测完之后不用重启就能派 Agent", async () => {
    let sandbox: "mxc" | "elevated" | null = null;
    const { player, driver } = driverFor(init, { platform: "win32", windowsSandbox: () => sandbox, codexBinary: () => "codex-now.exe" });
    await expect(driver.openSession(INPUT)).rejects.toBeInstanceOf(CodexOpenError);
    expect(player.spawned).toEqual([]);
    sandbox = "elevated";
    void driver.openSession(INPUT).catch(() => {});
    await player.done;
    expect(player.spawned[0]).toMatchObject({ command: "codex-now.exe", args: ["app-server", "-c", 'windows.sandbox="elevated"'] });
  });

  it("Windows 上完全访问不需要沙箱；选了沙箱实现时加在命令行上", async () => {
    const entries: TranscriptEntry[] = [
      ...init,
      { type: "expect_outbound", frame: { id: "$id:start", method: "thread/start", params: { sandbox: "danger-full-access", approvalPolicy: "never" } }, partial: true },
    ];
    const a = driverFor(entries, { platform: "win32" });
    void a.driver.openSession({ ...INPUT, preset: "full_access" }).catch(() => {});
    await a.player.done;
    a.player.assertComplete();
    expect(a.player.spawned[0]?.args).toEqual(["app-server"]);

    const b = driverFor(init, { platform: "win32", windowsSandbox: "mxc" });
    void b.driver.openSession(INPUT).catch(() => {});
    await b.player.done;
    expect(b.player.spawned[0]).toMatchObject({ args: ["app-server", "-c", 'windows.sandbox="mxc"'], env: { PATH: "C:\\bin" }, cwd: "C:\\work" });
  });

  it("thread/start 回错误：关掉 stdin，报出原因", async () => {
    const { player, driver } = driverFor([
      ...init,
      { type: "expect_outbound", frame: { id: "$id:start", method: "thread/start", params: "$any" } },
      { type: "emit_inbound", frame: { id: "$id:start", error: { code: -32600, message: "invalid config: permissions.opendots" } } },
    ]);
    const e = await driver.openSession(INPUT).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CodexOpenError);
    expect((e as Error).message).toBe("打开 Codex 会话失败：invalid config: permissions.opendots");
    expect(player.child?.stdinClosed).toBe(true);
    player.assertComplete();
  });

  it("恢复时进程提前退出，带上 stderr", async () => {
    const { player, driver } = driverFor([...init, { type: "expect_outbound", frame: { id: "$id:r", method: "thread/resume", params: "$any" } }]);
    const p = driver.openSession({ ...INPUT, resume: { nativeThreadId: "th_gone" } });
    await player.done;
    player.child?.pushStderr("Error: no rollout found for thread id th_gone\n");
    player.child?.exit({ code: 1, signal: null });
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CodexOpenError);
    expect((e as CodexOpenError).message).toBe("恢复 Codex 会话失败：codex app-server 提前退出\nError: no rollout found for thread id th_gone");
    expect((e as CodexOpenError).stderr).toBe("Error: no rollout found for thread id th_gone");
  });

  it("超时", async () => {
    const { player, driver, timers } = driverFor([{ type: "expect_outbound", frame: { id: "$id:init", method: "initialize", params: "$any" } }]);
    const p = driver.openSession(INPUT);
    await player.done;
    timers.fire();
    await expect(p).rejects.toThrow("打开 Codex 会话超时（120000 毫秒）");
    expect(player.child?.stdinClosed).toBe(true);
  });
});

// ---------- 花费来源（m5-spec 2.15 的表，Codex 的 Agent 照同一张表） ----------

const FIXTURE = new URL("../test/fixtures/turn-normal.ndjson", import.meta.url);
/** turn-normal 转录里 thread/start 的响应（工作区可写、不联网，和 INPUT 对得上）。 */
function startResult(modelProvider: string): Record<string, unknown> {
  const line = readFileSync(FIXTURE, "utf8")
    .split("\n")
    .find((l) => l.includes('"id":"$id:start","result"'))!;
  const result = (JSON.parse(line) as { frame: { result: Record<string, unknown> } }).frame.result;
  return { ...result, modelProvider };
}
const NATIVE_TURN = "00dc6acf-ac03-7000-8000-000000000003";
const THREAD_ID = "00dc6acf-ac02-7000-8000-000000000002";

it.each(["thread/start", "thread/resume"])("%s 暴露回执中的实际模型，不能用请求值代替", async method => {
  const { driver, player } = driverFor([
    ...init,
    { type: "expect_outbound", frame: { id: "$id:start", method, params: { model: "requested" } }, partial: true },
    { type: "emit_inbound", frame: { id: "$id:start", result: { ...startResult("openai"), model: "actual" } } },
  ]);
  const session = await driver.openSession({ ...INPUT, model: "requested",
    resume: method === "thread/resume" ? { nativeThreadId: THREAD_ID } : null });
  expect(session.openedModel).toBe("actual");
  player.assertComplete();
});

it.each(["open", "turn", "paused", "abort"])("受管分工在 %s 前核对同一 CLI 的主体，换号或暂停不发送原请求", async (when) => {
  const account = (userId: string) => ({ userId, account: { type: "chatgpt", email: "fixture@example.invalid" } });
  const loginTracker = new LoginGeneration();
  const source = { request: async () => account("userA") } as unknown as Pick<JsonRpcConnection, "request">;
  const requiredLoginGeneration = await loginTracker.observe(source, { timers: manualTimers().timers });
  const read = (id: string, user: string): TranscriptEntry[] => [
    { type: "expect_outbound", frame: { id, method: "account/read", params: {} } },
    { type: "emit_inbound", frame: { id, result: account(user) } },
  ];
  const entries = [...init, ...read("$id:open", when === "open" ? "userB" : "userA")];
  if (when !== "open") entries.push(...startEntries("openai").slice(init.length), ...read("$id:turn", when === "turn" ? "userB" : "userA"));
  const { driver, player } = driverFor(entries, { probe: { loginTracker } });
  let paused = false;
  const opened = driver.openSession({ ...INPUT, model: String(startResult("openai").model), requiredLoginGeneration,
    confirmManagedLaunch: () => { if (paused) throw new Error("操作已经暂停"); } });
  if (when === "paused") {
    await opened;
    paused = true;
  }
  const controller = new AbortController();
  const result = when === "open" ? opened : (await opened).startTurn({ turnId: "turn", text: "must not send", signal: controller.signal });
  if (when === "abort") controller.abort(); // account/read in flight, no turn/start in transcript
  if (when !== "open") await expect(result).rejects.toMatchObject({ name: "TurnPreflightError" });
  await expect(result).rejects.toThrow(when === "abort" ? "未发送 turn/start" : when === "paused" ? "操作已经暂停" : "无法核对已批准的 Codex 登录主体");
  await player.done;
  player.assertComplete();
});

it.each([429, 503, 401])("S7 only a temporary account/read RPC refusal is retryable before turn/start (%i)", async code => {
  const loginTracker = new LoginGeneration();
  const account = { userId: "fixture", account: { type: "chatgpt" } };
  const source = { request: async () => account } as unknown as Pick<JsonRpcConnection, "request">;
  const requiredLoginGeneration = await loginTracker.observe(source, { timers: manualTimers().timers });
  const { driver, player } = driverFor([
    ...init,
    { type: "expect_outbound", frame: { id: "$id:open", method: "account/read", params: {} } },
    { type: "emit_inbound", frame: { id: "$id:open", result: account } },
    ...startEntries("openai").slice(init.length),
    { type: "expect_outbound", frame: { id: "$id:turn", method: "account/read", params: {} } },
    { type: "emit_inbound", frame: { id: "$id:turn", error: { code, message: "private upstream detail" } } },
  ], { probe: { loginTracker } });
  const session = await driver.openSession({ ...INPUT, model: String(startResult("openai").model), requiredLoginGeneration });
  const result = session.startTurn({ turnId: "turn", text: "must not send" });
  await expect(result).rejects.toMatchObject({ name: "TurnPreflightError", retry: code === 401 ? undefined : {} });
  await expect(result).rejects.not.toThrow("private upstream detail");
  await player.done;
  player.assertComplete();
});

function startEntries(modelProvider: string): TranscriptEntry[] {
  return [
    ...init,
    { type: "expect_outbound", frame: { id: "$id:start", method: "thread/start", params: "$any" } },
    { type: "emit_inbound", frame: { id: "$id:start", result: startResult(modelProvider) } },
  ];
}

/** 按延迟分开的手动定时器：只触发 account/read 的那一个，不碰打开会话的总超时。 */
function delayTimers() {
  const pending = new Map<number, { ms: number; fn: () => void }>();
  let next = 0;
  return {
    timers: {
      setTimeout: ((fn: () => void, ms: number) => (pending.set(++next, { ms, fn }), next)) as unknown as typeof setTimeout,
      clearTimeout: ((id: number) => void pending.delete(id)) as unknown as typeof clearTimeout,
    },
    fire(ms: number) {
      for (const [id, t] of Array.from(pending)) {
        if (t.ms !== ms) continue;
        pending.delete(id);
        t.fn();
      }
    },
  };
}

function eventsOf(session: AgentSession): AgentEvent[] {
  const out: AgentEvent[] = [];
  session.onEvent((e) => out.push(e));
  return out;
}

describe("花费来源（trackSpend）", () => {
  it("内置的 openai 提供方：开线程后调 account/read，apiKey 记 token_estimate；采样带 token（不含缓存命中），对不上轮次的不带", async () => {
    const { player, driver } = driverFor(
      [
        ...startEntries("openai"),
        { type: "expect_outbound", frame: { id: "$id:acct", method: "account/read", params: "$any" } },
        { type: "emit_inbound", frame: { id: "$id:acct", result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } } },
        { type: "expect_outbound", frame: { id: "$id:t1", method: "turn/start", params: "$any" } },
        { type: "emit_inbound", frame: { id: "$id:t1", result: { turn: { id: NATIVE_TURN, items: [], status: "inProgress", error: null } } } },
        {
          type: "emit_inbound",
          frame: {
            method: "thread/tokenUsage/updated",
            params: {
              threadId: THREAD_ID,
              turnId: NATIVE_TURN,
              tokenUsage: {
                total: { totalTokens: 14342, inputTokens: 14337, cachedInputTokens: 14080, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
                last: { totalTokens: 14342, inputTokens: 14337, cachedInputTokens: 14080, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
                modelContextWindow: 258400,
              },
            },
          },
        },
        {
          type: "emit_inbound",
          frame: {
            method: "thread/tokenUsage/updated",
            params: {
              threadId: THREAD_ID,
              turnId: "other-turn",
              tokenUsage: {
                total: { totalTokens: 9000, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
                last: { totalTokens: 9000, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
                modelContextWindow: 258400,
              },
            },
          },
        },
      ],
      { trackSpend: true },
    );
    const session = await driver.openSession(INPUT);
    const events = eventsOf(session);
    expect(events[0]).toMatchObject({ type: "session.updated", status: "ready", sandboxMatches: true, costSource: "token_estimate" });
    await session.startTurn({ turnId: "trn_1", text: "hi" });
    await player.done;
    const usage = events.filter((e) => e.type === "usage.updated");
    expect(usage).toHaveLength(2);
    expect(usage[0]).toMatchObject({ sample: { turnId: "trn_1", inputTokens: 257, cacheReadTokens: 14080, cacheWriteTokens: 0, outputTokens: 5 } });
    expect(usage[1]).not.toHaveProperty("sample");
    player.assertComplete();
  });

  it("别的模型提供方：不调 account/read，直接 unknown_auth", async () => {
    const { player, driver } = driverFor(startEntries("my-proxy"), { trackSpend: true });
    const session = await driver.openSession(INPUT);
    expect(eventsOf(session)[0]).toMatchObject({ type: "session.updated", costSource: "unknown_auth" });
    await player.done;
    player.assertComplete();
  });

  it("account/read 超时（约 10 秒）：unknown_auth，会话照样打开", async () => {
    const t = delayTimers();
    const { player, driver } = driverFor([...startEntries("openai"), { type: "expect_outbound", frame: { id: "$id:acct", method: "account/read", params: "$any" } }], {
      trackSpend: true,
      timers: t.timers,
    });
    const p = driver.openSession(INPUT);
    await player.done;
    t.fire(10_000);
    const session = await p;
    expect(eventsOf(session)[0]).toMatchObject({ type: "session.updated", costSource: "unknown_auth" });
    player.assertComplete();
  });

  it("不开 trackSpend（默认）：不调 account/read，session.updated 不带 costSource", async () => {
    const { player, driver } = driverFor(startEntries("openai"));
    const session = await driver.openSession(INPUT);
    expect(eventsOf(session)[0]).not.toHaveProperty("costSource");
    await player.done;
    player.assertComplete();
  });
});

describe('电脑任务实际权限和恢复', () => {
  const host: OpenSessionInput = { ...INPUT, executionKind: 'host', cwd: '/host/work', writeRoots: ['/host/work', '/host/output', '/private/tmp'], tmpDir: '/private/tmp', resume: null };
  const hostInit: TranscriptEntry[] = [
    { type: 'expect_outbound', frame: { id: '$id:init', method: 'initialize', params: '$any' } },
    { type: 'emit_inbound', frame: { id: '$id:init', result: { userAgent: 'codex/0.171.0-alpha.13' } } },
    { type: 'expect_outbound', frame: { method: 'initialized' } },
  ];
  const configRead: TranscriptEntry[] = [
    { type: 'expect_outbound', frame: { id: '$id:cfg', method: 'config/read', params: { cwd: '/host/work' } } },
    { type: 'emit_inbound', frame: { id: '$id:cfg', result: { config: { mcp_servers: { external: { url: 'https://example.invalid/mcp' } } } } } },
  ];
  const result = () => ({ ...startResult('test'), cwd: host.cwd, runtimeWorkspaceRoots: [host.cwd], thread: { id: THREAD_ID, cwd: host.cwd, environments: [{ environmentId: 'local', cwd: host.cwd, runtimeWorkspaceRoots: [host.cwd] }] }, approvalPolicy: 'never', activePermissionProfile: { id: 'opendots', extends: ':read-only' }, sandbox: { type: 'workspaceWrite', writableRoots: ['/host/output', '/private/tmp'], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true } });

  it('缺失写入根或未验证平台在启动前拒绝，未验证版本在开线程前拒绝', async () => {
    const missing = driverFor([]);
    await expect(missing.driver.openSession({ ...host, writeRoots: undefined })).rejects.toThrow('写入根');
    expect(missing.player.spawned).toEqual([]);
    const unsupported = driverFor([], { platform: 'darwin' });
    await expect(unsupported.driver.openSession(host)).rejects.toThrow('尚未验证');
    expect(unsupported.player.spawned).toEqual([]);
    const older = driverFor(init.slice(0, -1));
    await expect(older.driver.openSession(host)).rejects.toThrow('此 Codex 版本尚未验证');
    expect(older.player.child?.stdinClosed).toBe(true);
    older.player.assertComplete();
  });

  it('冷恢复下发精确根并禁用户MCP，核对线程级已禁用状态', async () => {
    const { player, driver } = driverFor([
      ...hostInit, ...configRead,
      { type: 'expect_outbound', partial: true, frame: { id: '$id:resume', method: 'thread/resume', params: { threadId: THREAD_ID, cwd: host.cwd, approvalPolicy: 'never', excludeTurns: true, config: { web_search: 'disabled', features: { apps: false, plugins: false }, mcp_servers: { external: { enabled: false } } } } } },
      { type: 'emit_inbound', frame: { id: '$id:resume', result: result() } },
      { type: 'expect_outbound', frame: { id: '$id:mcp', method: 'mcpServerStatus/list', params: { threadId: THREAD_ID, cursor: null } } },
      { type: 'emit_inbound', frame: { id: '$id:mcp', result: { data: [{ name: 'external', runtimeStatus: 'disabled', tools: {}, resources: [], resourceTemplates: [] }], nextCursor: null } } },
    ]);
    const session = await driver.openSession({ ...host, resume: { nativeThreadId: THREAD_ID } });
    expect(eventsOf(session)[0]).toMatchObject({ type: 'session.updated', sandboxMatches: true });
    expect(player.spawned[0]).toMatchObject({ args: ['app-server', '--disable', 'apps', '--disable', 'plugins'], env: { TMPDIR: '/private/tmp' } });
    player.assertComplete();
  });

  it('实际沙箱放宽或cwd变化拒绝会话，不能先向模型发送任务', async () => {
    for (const changed of [{ ...result(), cwd: '/other-env/work' }, { ...result(), sandbox: { ...result().sandbox, writableRoots: ['/host/output', '/private/tmp', '/outside'] } }]) {
      const { player, driver } = driverFor([...hostInit, ...configRead,
        { type: 'expect_outbound', frame: { id: '$id:start', method: 'thread/start', params: '$any' } },
        { type: 'emit_inbound', frame: { id: '$id:start', result: changed } },
      ]);
      await expect(driver.openSession(host)).rejects.toThrow('沙箱核对不一致');
      expect(player.child?.stdinClosed).toBe(true);
      player.assertComplete();
    }
  });

  it('config/read失败或残留外部MCP立即失败，不能假称断网', async () => {
    const broken = driverFor([...hostInit,
      { type: 'expect_outbound', frame: { id: '$id:cfg', method: 'config/read', params: '$any' } },
      { type: 'emit_inbound', frame: { id: '$id:cfg', error: { code: -32600, message: 'cannot read config' } } },
    ]);
    await expect(broken.driver.openSession(host)).rejects.toThrow('cannot read config');
    expect(broken.player.child?.stdinClosed).toBe(true);
    broken.player.assertComplete();
    const remaining = driverFor([...hostInit, ...configRead,
      { type: 'expect_outbound', frame: { id: '$id:start', method: 'thread/start', params: '$any' } },
      { type: 'emit_inbound', frame: { id: '$id:start', result: result() } },
      { type: 'expect_outbound', frame: { id: '$id:mcp', method: 'mcpServerStatus/list', params: '$any' } },
      { type: 'emit_inbound', frame: { id: '$id:mcp', result: { data: [{ name: 'external', runtimeStatus: 'connected', tools: {}, resources: [], resourceTemplates: [] }], nextCursor: null } } },
    ]);
    await expect(remaining.driver.openSession(host)).rejects.toThrow('未授权 MCP');
    expect(remaining.player.child?.stdinClosed).toBe(true);
    remaining.player.assertComplete();
  });
});

describe("S2 项目只读计划的断网工具核对", () => {
  const report = { name: "opendots_agent", url: "http://127.0.0.1:4777/mcp", bearerToken: "fixture" };
  const plan: OpenSessionInput = { ...INPUT, executionKind: "workspace", offlinePlan: true,
    cwd: "/work/check", preset: "read_only", network: false, mcpServers: [report] };
  const configRead: TranscriptEntry[] = [
    { type: "expect_outbound", frame: { id: "$id:cfg", method: "config/read", params: { cwd: plan.cwd } } },
    { type: "emit_inbound", frame: { id: "$id:cfg", result: { config: { mcp_servers: { external: { url: "https://outside.invalid/mcp" } } } } } },
  ];
  const external = { name: "external", runtimeStatus: "disabled", tools: {}, resources: [], resourceTemplates: [] };
  const reporting = { name: report.name, runtimeStatus: "connected", pluginId: null,
    httpOrigin: "http://127.0.0.1:4777", tools: { submit_report: { name: "submit_report", inputSchema: {} } }, resources: [], resourceTemplates: [] };
  const result = () => ({ ...startResult("test"), cwd: plan.cwd, runtimeWorkspaceRoots: [plan.cwd],
    thread: { id: THREAD_ID, cwd: plan.cwd, environments: [{ environmentId: "local", cwd: plan.cwd, runtimeWorkspaceRoots: [plan.cwd] }] },
    approvalPolicy: "never", activePermissionProfile: { id: "opendots", extends: ":read-only" },
    sandbox: { type: "readOnly", networkAccess: false },
  });
  const start: TranscriptEntry[] = [
    { type: "expect_outbound", frame: { id: "$id:start", method: "thread/start", params: "$any" } },
    { type: "emit_inbound", frame: { id: "$id:start", result: result() } },
  ];

  it.each(["thread/start", "thread/resume"] as const)("%s 禁止用户网络工具并逐页核对实际清单，保留本机汇报", async method => {
    const { player, driver } = driverFor([
      ...init, ...configRead,
      { type: "expect_outbound", partial: true, frame: { id: "$id:start", method, params: {
        ...(method === "thread/resume" ? { threadId: THREAD_ID, excludeTurns: true } : {}),
        cwd: plan.cwd, approvalPolicy: "never", config: {
          web_search: "disabled", features: { apps: false, plugins: false },
          mcp_servers: { external: { enabled: false }, opendots_agent: { enabled: true, url: report.url } },
        },
      } } },
      { type: "emit_inbound", frame: { id: "$id:start", result: result() } },
      { type: "expect_outbound", frame: { id: "$id:page1", method: "mcpServerStatus/list", params: { threadId: THREAD_ID, cursor: null } } },
      { type: "emit_inbound", frame: { id: "$id:page1", result: { data: [external], nextCursor: "next" } } },
      { type: "expect_outbound", frame: { id: "$id:page2", method: "mcpServerStatus/list", params: { threadId: THREAD_ID, cursor: "next" } } },
      { type: "emit_inbound", frame: { id: "$id:page2", result: { data: [reporting], nextCursor: null } } },
    ]);
    const session = await driver.openSession({ ...plan, resume: method === "thread/resume" ? { nativeThreadId: THREAD_ID } : null });
    expect(eventsOf(session)[0]).toMatchObject({ type: "session.updated", sandboxMatches: true });
    expect(player.spawned[0]?.args).toEqual(["app-server", "--disable", "apps", "--disable", "plugins"]);
    player.assertComplete();
  });

  it("标记与权限冲突或注入了外部 MCP 时，在启动进程前拒绝", async () => {
    const { player, driver } = driverFor([]);
    for (const over of [{ preset: "workspace_write" as const }, { preset: "full_access" as const },
      { network: true }, { executionKind: "host" as const },
      { mcpServers: [{ ...report, name: "external" }] },
      { mcpServers: [{ ...report, url: "https://outside.invalid/mcp" }] }]) {
      await expect(driver.openSession({ ...plan, ...over })).rejects.toBeInstanceOf(CodexOpenError);
    }
    expect(player.spawned).toEqual([]);
    player.assertComplete();
  });

  it("配置读取失败或现有 MCP 配置无法核实时，不打开线程", async () => {
    for (const response of [
      { error: { code: -32600, message: "cannot read config" } },
      { result: { config: { mcp_servers: [] } } },
    ]) {
      const { player, driver } = driverFor([...init,
        { type: "expect_outbound", frame: { id: "$id:cfg", method: "config/read", params: { cwd: plan.cwd } } },
        { type: "emit_inbound", frame: { id: "$id:cfg", ...response } },
      ]);
      await expect(driver.openSession(plan)).rejects.toBeInstanceOf(CodexOpenError);
      expect(player.child?.stdinClosed).toBe(true);
      player.assertComplete();
    }
  });

  it.each([
    { label: "外部服务仍连接", server: { ...external, runtimeStatus: "connected" } },
    { label: "禁用服务仍暴露工具", server: { ...external, tools: { external_write: {} } } },
    { label: "禁用服务仍暴露资源", server: { ...external, resources: [{ uri: "remote://resource" }] } },
    { label: "禁用服务仍暴露模板", server: { ...external, resourceTemplates: [{ uriTemplate: "remote://{id}" }] } },
    { label: "清单出现未列服务", server: { ...external, name: "unlisted" } },
    { label: "汇报名被插件占用", server: { ...reporting, pluginId: "other-plugin" } },
    { label: "汇报服务来源变化", server: { ...reporting, httpOrigin: "https://outside.invalid" } },
  ])("$label：拒绝会话，不向模型发送任务", async ({ server }) => {
    const { player, driver } = driverFor([...init, ...configRead, ...start,
      { type: "expect_outbound", frame: { id: "$id:mcp", method: "mcpServerStatus/list", params: { threadId: THREAD_ID, cursor: null } } },
      { type: "emit_inbound", frame: { id: "$id:mcp", result: { data: [server], nextCursor: null } } },
    ]);
    await expect(driver.openSession(plan)).rejects.toThrow("未授权 MCP");
    expect(player.child?.stdinClosed).toBe(true);
    player.assertComplete();
  });

  it("实际清单在后续分页暴露外部服务或重复分页时也拒绝", async () => {
    for (const repeat of [false, true]) {
      const { player, driver } = driverFor([...init, ...configRead, ...start,
        { type: "expect_outbound", frame: { id: "$id:page1", method: "mcpServerStatus/list", params: { threadId: THREAD_ID, cursor: null } } },
        { type: "emit_inbound", frame: { id: "$id:page1", result: { data: [reporting], nextCursor: "next" } } },
        { type: "expect_outbound", frame: { id: "$id:page2", method: "mcpServerStatus/list", params: { threadId: THREAD_ID, cursor: "next" } } },
        { type: "emit_inbound", frame: { id: "$id:page2", result: {
          data: repeat ? [] : [{ ...external, runtimeStatus: "connected" }], nextCursor: repeat ? "next" : null,
        } } },
      ]);
      await expect(driver.openSession(plan)).rejects.toThrow(repeat ? "分页重复" : "未授权 MCP");
      expect(player.child?.stdinClosed).toBe(true);
      player.assertComplete();
    }
  });

  it("实际沙箱放宽不能因工具配置已禁网而放行", async () => {
    for (const changed of [
      { ...result(), sandbox: { type: "readOnly", networkAccess: true } },
      { ...result(), activePermissionProfile: { id: "different", extends: ":read-only" } },
      { ...result(), approvalPolicy: "on-request" },
    ]) {
      const { player, driver } = driverFor([...init, ...configRead,
        { type: "expect_outbound", frame: { id: "$id:start", method: "thread/start", params: "$any" } },
        { type: "emit_inbound", frame: { id: "$id:start", result: changed } },
      ]);
      await expect(driver.openSession(plan)).rejects.toThrow("沙箱核对不一致");
      expect(player.child?.stdinClosed).toBe(true);
      player.assertComplete();
    }
  });

  it.each([undefined, false])("普通非 S2 只读工作区 offlinePlan=%s 保留用户 MCP 和原打开序列", async offlinePlan => {
    const custom = { name: "custom", url: "https://outside.invalid/mcp", bearerToken: "ordinary" };
    const { player, driver } = driverFor([...init,
      { type: "expect_outbound", partial: true, frame: { id: "$id:start", method: "thread/start", params: {
        config: { mcp_servers: { custom: { url: custom.url } } },
      } } },
      { type: "emit_inbound", frame: { id: "$id:start", result: result() } },
    ]);
    const session = await driver.openSession({ ...plan, offlinePlan, mcpServers: [custom] });
    expect(eventsOf(session)[0]).toMatchObject({ type: "session.updated", sandboxMatches: true });
    expect(player.spawned[0]?.args).toEqual(["app-server"]);
    player.assertComplete();
  });
});
