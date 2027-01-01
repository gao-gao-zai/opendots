// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 当 Dot 的大脑的驱动（m5-spec 3.2–3.8、3.10、3.11）：打开的先后、开线程前的配置检查和 dotToolCheck、
// 开线程后自检的三项、恢复失败、花费来源；运行中的送达、插话拒绝、审批一律拒绝推 builtin_tool、Dot 工具的结果
// 等读数之后推、读数的质量、额度用完、进程退出。进程换成进程内的假 app-server：不起进程、不调模型、不碰 ~/.codex。
import { describe, expect, it } from "vitest";
import type { DotBrainEvent, DotBrainOpenInput, DotToolCheck, ManagedChild, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { dotConfigFingerprint } from "./dot-config.ts";
import { CODEX_DOT_CAPABILITIES, CodexDotOpenError, UNSEEN_TOOL, createCodexDotDriver, type CodexDotDriverDeps, type DotToolCheckRequest } from "./dot-driver.ts";

interface Frame {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}

/** 处理函数返回它：回一个 JSON-RPC 错误。 */
class Fail {
  readonly message: string;
  readonly data: unknown;
  constructor(message: string, data: unknown = null) {
    this.message = message;
    this.data = data;
  }
}

/** later：在这个请求的响应之后再推一帧（推通知用）。 */
type Handlers = Record<string, (params: Record<string, unknown>, later: (frame: unknown) => void) => unknown>;

/** 进程内的假 `codex app-server`：记下我们发的帧，按方法名回结果（下一拍回，接近真实的 IO）；测试可以直接推通知和服务端请求。 */
function fakeCodex(handlers: Handlers) {
  const sent: Frame[] = [];
  const spawned: SpawnSpec[] = [];
  const terminated: string[] = [];
  let out: (c: string) => void = () => {};
  let err: (c: string) => void = () => {};
  let exit: (i: { code: number | null; signal: string | null }) => void = () => {};
  const push = (frame: unknown) => out(JSON.stringify(frame) + "\n");
  const child: ManagedChild = {
    processId: "proc_1",
    pid: 4242,
    write: (data) => {
      for (const line of data.split("\n")) {
        if (!line) continue;
        const f = JSON.parse(line) as Frame;
        sent.push(f);
        if (typeof f.method !== "string" || f.id === undefined) continue;
        const h = handlers[f.method];
        // 处理函数里排的帧要晚于响应：响应在下一拍，它们在下下拍。
        const later = (frame: unknown) => setImmediate(() => setImmediate(() => push(frame)));
        const r = h ? h(f.params ?? {}, later) : new Fail(`假 app-server 没有 ${f.method}`);
        setImmediate(() => push(r instanceof Fail ? { id: f.id, error: { code: -32000, message: r.message, data: r.data } } : { id: f.id, result: r }));
      }
    },
    closeStdin: () => {},
    onStdout: (l) => (out = l),
    onStderr: (l) => (err = l),
    exited: new Promise((r) => (exit = r)),
  };
  const processManager: ProcessManager = {
    spawn: async (spec) => (spawned.push(spec), child),
    terminate: async (id) => {
      terminated.push(id);
      exit({ code: null, signal: "SIGKILL" });
    },
  };
  return {
    processManager,
    sent,
    spawned,
    terminated,
    push,
    stderr: (s: string) => err(s),
    exit: (code: number) => exit({ code, signal: null }),
    methods: () => sent.filter((f) => f.method).map((f) => f.method),
    request: (method: string) => sent.find((f) => f.method === method && f.id !== undefined)!,
  };
}

const CONFIG = { model: "gpt-5.5", model_provider: "openai", model_context_window: 258_400, mcp_servers: { github: { url: "https://x" } }, features: {} };
const THREAD = (id: string) => ({ thread: { id }, sandbox: { type: "readOnly", networkAccess: false }, activePermissionProfile: { id: "opendots_dot" }, approvalPolicy: "untrusted", approvalsReviewer: "user" });
const status = (name: string, runtimeStatus: string | null, tools: string[] = [], toolsError: string | null = null) => ({ name, runtimeStatus, tools: Object.fromEntries(tools.map((t) => [t, {}])), toolsError });
const STATUSES = { data: [status("opendots_dot", "connected", ["capabilities", "ask_user"]), status("github", "disabled")], nextCursor: null };
const CHECK: DotToolCheck = { version: "0.169.0", model: "gpt-5.5", configFingerprint: dotConfigFingerprint(CONFIG), ok: true, visibleTools: ["mcp__opendots_dot/capabilities"], message: null, checkedAt: "2026-11-19T00:00:00.000Z" };

const INPUT: DotBrainOpenInput = {
  dotId: "dot_1",
  sessionId: "dss_1",
  nativeThreadId: null,
  systemPrompt: "SYS",
  tools: [
    { name: "capabilities", description: "", parameters: {} },
    { name: "ask_user", description: "", parameters: {} },
  ],
  mcp: { url: "http://127.0.0.1:7999/dot-mcp", token: "tok" },
  model: null,
  effort: null,
  contextWindow: null,
  dirs: { cwd: "/d/work", stateDir: "/d/state", tmpDir: "/d/tmp" },
  auth: {},
  denyRead: [],
};

function handlers(over: Handlers = {}): Handlers {
  return {
    initialize: () => ({ userAgent: "codex/0.169.0" }),
    "config/read": () => ({ config: CONFIG, origins: {} }),
    "thread/start": () => THREAD("thr_1"),
    "thread/resume": () => THREAD("thr_old"),
    "mcpServerStatus/list": () => STATUSES,
    "account/read": () => ({ account: { type: "chatgpt" } }),
    "thread/unsubscribe": () => ({}),
    ...over,
  };
}

function setup(h: Handlers, over: Partial<CodexDotDriverDeps> & { check?: (req: DotToolCheckRequest, n: number) => DotToolCheck } = {}) {
  const codex = fakeCodex(h);
  const checks: DotToolCheckRequest[] = [];
  const { check, ...rest } = over;
  const driver = createCodexDotDriver({
    processManager: codex.processManager,
    codexBinary: "/opt/codex",
    codexHome: "/d/codex-home",
    platform: "linux",
    windowsSandbox: null,
    baseEnv: { PATH: "/bin" },
    version: "0.169.0",
    defaultModel: null,
    autoCompactFraction: 0.9,
    toolTimeoutSec: 120,
    modelCatalog: async (v) => `/d/catalog/${v}.json`,
    ensureToolCheck: async (req) => (checks.push(req), check ? check(req, checks.length) : CHECK),
    selfCheckPollMs: 1,
    ...rest,
  });
  return { codex, driver, checks };
}

describe("Codex 的 Dot 驱动：打开（m5-spec 3.2–3.5、3.10、3.11）", () => {
  it("重新检测期间等待同一轮程序、版本和沙箱，不能提前启动旧程序", async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let ready = false;
    const t = setup(handlers(), {
      platform: "win32",
      waitForProbe: () => pending,
      version: () => ready ? "0.169.0" : null,
      windowsSandbox: () => ready ? "mxc" : null,
      codexBinary: () => ready ? "D:\\new\\codex.exe" : "D:\\old\\codex.exe",
    });
    const opened = t.driver.open(INPUT);
    expect(t.codex.spawned).toHaveLength(0);
    ready = true;
    release();
    const { session } = await opened;
    expect(t.codex.spawned[0]?.command).toBe("D:\\new\\codex.exe");
    await session.close();
  });
  it.each([null, "thr_old"])("关闭登录态内置 Apps，新建或恢复 %s 后仍核对 codex_apps 已禁用", async (nativeThreadId) => {
    const version = "0.171.0-alpha.13";
    const config = { ...CONFIG, features: { apps: true } };
    const h = handlers({
      "config/read": () => ({ config, origins: { "features.apps": {} } }),
      "mcpServerStatus/list": () => ({ data: [...STATUSES.data, status("codex_apps", "disabled")], nextCursor: null }),
    });
    const t = setup(h, { version, check: () => ({ ...CHECK, version, configFingerprint: dotConfigFingerprint(config) }) });
    const { session, result } = await t.driver.open({ ...INPUT, nativeThreadId });
    expect(result.selfCheck.ok).toBe(true);
    expect(t.codex.spawned[0]!.args).toEqual(["app-server", "--disable", "plugins", "--disable", "apps"]);
    expect(t.codex.request(nativeThreadId ? "thread/resume" : "thread/start").params).toMatchObject({ config: { features: { apps: false } } });
    expect(t.checks).toHaveLength(1);
    await session.close();
  });

  it.each(["connected", "failed", "notStarted", "starting", null])("内置 codex_apps 仍为 %s 时自检照样拒绝，不给内置服务豁免", async (runtimeStatus) => {
    const t = setup(handlers({ "mcpServerStatus/list": () => ({ data: [...STATUSES.data, status("codex_apps", runtimeStatus)], nextCursor: null }) }));
    const { result } = await t.driver.open(INPUT);
    expect(result.selfCheck.ok).toBe(false);
    expect(result.selfCheck.message).toContain(`其他 MCP 服务仍未关闭：codex_apps（${runtimeStatus ?? "unknown"}）`);
    expect(t.codex.methods()).not.toContain("turn/start");
    expect(t.codex.methods()).not.toContain("account/read");
    expect(t.codex.terminated).toEqual(["proc_1"]);
  });

  it.each([null, "thr_old"])("Codex 0.171 开着 wake_on_agent_messages 时仍核对工具，并在新建或恢复 %s 中关闭原生唤醒", async (nativeThreadId) => {
    const version = "0.171.0-alpha.13";
    const config = { ...CONFIG, features: { wake_on_agent_messages: true } };
    const fingerprint = dotConfigFingerprint(config);
    const h = handlers({ "config/read": () => ({ config, origins: { "features.wake_on_agent_messages": {} } }) });
    const t = setup(h, { version, check: () => ({ ...CHECK, version, configFingerprint: fingerprint }) });
    const { session } = await t.driver.open({ ...INPUT, nativeThreadId });
    expect(t.checks).toEqual([{ version, model: "gpt-5.5", fingerprint, force: false }]);
    expect(t.codex.request(nativeThreadId ? "thread/resume" : "thread/start").params).toMatchObject({
      config: { features: { wake_on_agent_messages: false, multi_agent: false, multi_agent_v2: false } },
    });
    await session.close();

    const bad = setup(h, { version, check: () => ({ ...CHECK, version, configFingerprint: fingerprint, ok: false, message: "多出来的工具：exec" }) });
    await expect(bad.driver.open({ ...INPUT, nativeThreadId })).rejects.toMatchObject({ brainError: "config_rejected", message: expect.stringContaining("多出来的工具：exec") });
    expect(bad.codex.methods()).not.toContain("thread/start");
    expect(bad.codex.methods()).not.toContain("thread/resume");
  });

  it("--disable plugins、归 Dot、TMPDIR；initialize→config/read→核对→thread/start（模型目录、阈值、你的服务关）→等 opendots_dot 连上→account/read", async () => {
    let polls = 0;
    const t = setup(handlers({ "mcpServerStatus/list": () => (++polls === 1 ? { data: [status("opendots_dot", "starting")], nextCursor: null } : STATUSES) }));
    const { session, result } = await t.driver.open(INPUT);
    expect(t.codex.spawned[0]).toMatchObject({
      owner: { kind: "dot", id: "dot_1" },
      command: "/opt/codex",
      args: ["app-server", "--disable", "plugins", "--disable", "apps"],
      cwd: "/d/work",
      env: { PATH: "/bin", CODEX_HOME: "/d/codex-home", TMPDIR: "/d/tmp" },
    });
    expect(t.codex.methods()).toEqual(["initialize", "initialized", "config/read", "thread/start", "mcpServerStatus/list", "mcpServerStatus/list", "account/read"]);
    expect(t.checks).toEqual([{ version: "0.169.0", model: "gpt-5.5", fingerprint: CHECK.configFingerprint, force: false }]);
    expect(t.codex.request("thread/start").params).toMatchObject({
      approvalPolicy: "untrusted",
      developerInstructions: "SYS",
      model: "gpt-5.5",
      config: {
        model_catalog_json: "/d/catalog/0.169.0.json",
        model_auto_compact_token_limit: 232_560,
        mcp_servers: { github: { enabled: false }, opendots_dot: { url: INPUT.mcp.url, http_headers: { Authorization: "Bearer tok" } } },
      },
    });
    expect(result).toEqual({
      nativeThreadId: "thr_1",
      contextWindow: 258_400,
      autoCompactLimit: 232_560,
      version: "0.169.0",
      selfCheck: { ok: true, message: null, visibleTools: ["ask_user", "capabilities"] },
      costSource: "unmetered",
    });
    expect(session.capabilities).toBe(CODEX_DOT_CAPABILITIES);
    await session.close();
    expect(t.codex.methods()).toContain("thread/unsubscribe");
    expect(t.codex.terminated).toEqual(["proc_1"]);
  });

  it("自检不过（沙箱不对、Dot 工具多了少了、你的 MCP 服务关不掉；opendots_dot 没连上）：写清原因，关掉会话，不查花费来源", async () => {
    const t = setup(
      handlers({
        "thread/start": () => ({ ...THREAD("thr_1"), sandbox: { type: "workspaceWrite", networkAccess: false, writableRoots: [], excludeSlashTmp: false } }),
        "mcpServerStatus/list": () => ({ data: [status("opendots_dot", "connected", ["capabilities", "exec"]), status("github", "connected")], nextCursor: null }),
      }),
    );
    const { result } = await t.driver.open(INPUT);
    expect(result.selfCheck).toMatchObject({ ok: false, visibleTools: ["capabilities", "exec"] });
    expect(result.selfCheck.message).toContain("沙箱是 workspaceWrite，预期 readOnly");
    expect(result.selfCheck.message).toContain("多了 exec，少了 ask_user");
    expect(result.selfCheck.message).toContain("其他 MCP 服务仍未关闭：github（connected）");
    expect(result.costSource).toBeNull();
    expect(t.codex.methods()).not.toContain("account/read");
    expect(t.codex.terminated).toEqual(["proc_1"]);
    const down = setup(handlers({ "mcpServerStatus/list": () => ({ data: [status("opendots_dot", "failed", [], "401")], nextCursor: null }) }));
    expect((await down.driver.open(INPUT)).result.selfCheck.message).toContain("OpenDots 的 MCP 服务没连上（状态 failed：401）");
  });

  it("开线程前就不开（config_rejected）：保留的 MCP 服务名；核对没过；存着的指纹对不上就 force 重跑，重跑还对不上。不发 thread/start，进程结束", async () => {
    const reserved = setup(handlers({ "config/read": () => ({ config: { ...CONFIG, mcp_servers: { opendots_agent: { url: "x" } } }, origins: {} }) }));
    await expect(reserved.driver.open(INPUT)).rejects.toMatchObject({ name: "CodexDotOpenError", brainError: "config_rejected" });
    expect(reserved.checks).toEqual([]);
    expect(reserved.codex.terminated).toEqual(["proc_1"]);

    const bad = setup(handlers(), { check: () => ({ ...CHECK, ok: false, message: "多出来的工具：exec" }) });
    await expect(bad.driver.open(INPUT)).rejects.toMatchObject({ brainError: "config_rejected", message: "Codex 0.169.0 的自带工具关不干净：多出来的工具：exec" });
    expect(bad.codex.methods()).not.toContain("thread/start");

    const staleOnce = setup(handlers(), { check: (_r, n) => (n === 1 ? { ...CHECK, configFingerprint: "sha256:old" } : CHECK) });
    await staleOnce.driver.open(INPUT);
    expect(staleOnce.checks.map((c) => c.force)).toEqual([false, true]);

    const stale = setup(handlers(), { check: () => ({ ...CHECK, configFingerprint: "sha256:old" }) });
    const e = await stale.driver.open(INPUT).catch((x: unknown) => x);
    expect(e).toMatchObject({ brainError: "config_rejected" });
    expect((e as Error).message).toContain("和你的生效配置对不上");
    expect(stale.codex.methods()).not.toContain("thread/start");

    // 还不知道版本：不起进程，不带 brainError。
    const noVersion = setup(handlers(), { version: null });
    const nv = await noVersion.driver.open(INPUT).catch((x: unknown) => x);
    expect(nv).toBeInstanceOf(CodexDotOpenError);
    expect((nv as CodexDotOpenError).brainError).toBeUndefined();
    expect(noVersion.codex.spawned).toEqual([]);
  });

  it("D-308 的退路（readOnlyFallback）：核对没过也照样开，线程参数和权限配置一字不改，结果带 readOnlyFallback；审批照样拒绝、照样推 builtin_tool", async () => {
    const BAD = { ...CHECK, ok: false, message: "多出来的工具：exec" };
    // 不勾：照样拒绝（上一条已经测过），勾了核对通过：照常，不带 readOnlyFallback。
    const normal = setup(handlers(), {});
    const r0 = (await normal.driver.open({ ...INPUT, readOnlyFallback: true })).result;
    expect(r0.readOnlyFallback).toBeUndefined();
    const plain = normal.codex.request("thread/start").params;

    const t = setup(handlers({ "turn/start": () => ({ turn: { id: "turn_1" } }) }), { check: () => BAD });
    const { session, result } = await t.driver.open({ ...INPUT, readOnlyFallback: true });
    expect(result).toMatchObject({ nativeThreadId: "thr_1", readOnlyFallback: true, selfCheck: { ok: true }, costSource: "unmetered" });
    const params = t.codex.request("thread/start").params!;
    expect(params).toEqual(plain);
    // 核对没跑成（超时）的勾了也不开：等于没核对过，先重新核对（网页审查 F-04）
    const timeout = setup(handlers(), { check: () => ({ ...CHECK, ok: false, message: "核对超时（120000 毫秒）", failure: "not_run" as const }) });
    await expect(timeout.driver.open({ ...INPUT, readOnlyFallback: true })).rejects.toMatchObject({
      brainError: "config_rejected",
      message: "Codex 0.169.0 的自带工具没核对成：核对超时（120000 毫秒）",
    });
    expect(timeout.codex.methods()).not.toContain("thread/start");
    // 带种类、多出了自带工具的：照样放行
    const extra = setup(handlers(), { check: () => ({ ...BAD, failure: "extra_tools" as const, extraTools: ["exec"] }) });
    expect((await extra.driver.open({ ...INPUT, readOnlyFallback: true })).result.readOnlyFallback).toBe(true);
    expect(params).toMatchObject({
      approvalPolicy: "untrusted",
      config: { default_permissions: "opendots_dot", permissions: { opendots_dot: { extends: ":read-only", filesystem: { ":root": "deny" }, network: { enabled: false } } } },
    });
    const events: DotBrainEvent[] = [];
    session.onEvent((e) => events.push(e));
    await session.deliver("一", "turn");
    t.codex.push({ id: 91, method: "item/commandExecution/requestApproval", params: { threadId: "thr_1", turnId: "turn_1", itemId: "c9", command: "cat /etc/hostname" } });
    expect(t.codex.sent).toContainEqual({ id: 91, result: { decision: "decline" } });
    expect(events).toContainEqual({ type: "item", item: expect.objectContaining({ kind: "builtin_tool", nativeId: "c9", tool: "item/commandExecution/requestApproval" }) });
    await session.close();
  });

  it("恢复：thread/resume 带新凭据、excludeTurns；找不到线程是 resume_failed；别的错误不带 brainError", async () => {
    const ok = setup(handlers());
    expect((await ok.driver.open({ ...INPUT, nativeThreadId: "thr_old" })).result.nativeThreadId).toBe("thr_old");
    expect(ok.codex.request("thread/resume").params).toMatchObject({ threadId: "thr_old", excludeTurns: true, config: { mcp_servers: { opendots_dot: { http_headers: { Authorization: "Bearer tok" } } } } });
    expect(ok.codex.methods()).not.toContain("thread/start");

    const gone = setup(handlers({ "thread/resume": () => new Fail("no rollout found for thread id thr_old") }));
    await expect(gone.driver.open({ ...INPUT, nativeThreadId: "thr_old" })).rejects.toMatchObject({ brainError: "resume_failed" });
    expect(gone.codex.terminated).toEqual(["proc_1"]);

    const other = setup(handlers({ "thread/resume": () => new Fail("disk full") }));
    const e = (await other.driver.open({ ...INPUT, nativeThreadId: "thr_old" }).catch((x: unknown) => x)) as CodexDotOpenError;
    expect(e).toBeInstanceOf(CodexDotOpenError);
    expect(e.brainError).toBeUndefined();
    expect(e.message).toContain("恢复 Codex 大脑的线程失败：disk full");
  });
});

describe("Codex 的 Dot 驱动：运行中（m5-spec 3.6–3.8）", () => {
  async function opened(over: Handlers = {}) {
    const t = setup(handlers({ "turn/start": () => ({ turn: { id: "turn_1" } }), ...over }));
    const { session } = await t.driver.open(INPUT);
    const events: DotBrainEvent[] = [];
    session.onEvent((e) => events.push(e));
    const n = (method: string, params: object) => t.codex.push({ method, params: { threadId: "thr_1", turnId: "turn_1", ...params } });
    return { ...t, session, events, n };
  }
  const usage = (input: number, total: number) => ({
    tokenUsage: { last: { inputTokens: input, outputTokens: 200, cachedInputTokens: 28_000, totalTokens: total, reasoningOutputTokens: 0 }, total: { inputTokens: input, outputTokens: 200, cachedInputTokens: 28_000, totalTokens: total, reasoningOutputTokens: 0 }, modelContextWindow: 258_400 },
  });
  const mcp = (status: string, result: unknown) => ({ type: "mcpToolCall", id: "m1", server: "opendots_dot", tool: "capabilities", arguments: { a: 1 }, status, result, error: null });

  it("回答增量在完整条目之前发出，忽略别的线程/轮次、空片段和完成后迟到的片段", async () => {
    const t = await opened();
    await t.session.deliver("你好", "turn");
    t.n("item/agentMessage/delta", { itemId: "a1", delta: "你" });
    expect(t.events.at(-1)).toEqual({ type: "text.delta", nativeId: "a1", text: "你" });
    expect(t.events.filter((e) => e.type === "item")).toEqual([]);
    t.n("item/agentMessage/delta", { itemId: "a1", delta: "好" });
    t.n("item/agentMessage/delta", { threadId: "thr_other", itemId: "a1", delta: "错" });
    t.n("item/agentMessage/delta", { turnId: "turn_old", itemId: "a1", delta: "错" });
    t.n("item/agentMessage/delta", { itemId: "a1", delta: "" });
    t.n("item/completed", { item: { type: "agentMessage", id: "a1", text: "你好" } });
    t.n("item/agentMessage/delta", { itemId: "a1", delta: "迟到" });
    t.n("turn/completed", { turn: { id: "turn_1", status: "completed", items: [] } });
    t.n("item/agentMessage/delta", { itemId: "a2", delta: "结束后" });
    expect(t.events.filter((e) => e.type === "text.delta")).toEqual([
      { type: "text.delta", nativeId: "a1", text: "你" },
      { type: "text.delta", nativeId: "a1", text: "好" },
    ]);
    expect(t.events.filter((e) => e.type === "item")).toEqual([
      { type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "你好", tool: null, data: null } },
    ]);
    await t.session.close();
  });

  it("送达靠 userMessage 的文字认；插话拒绝；审批一律拒绝推 builtin_tool（同一条只推一次）；Dot 工具的结果等读数之后推；读数的质量", async () => {
    const t = await opened({ "turn/steer": () => new Fail("busy", { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "review" } } }) });
    expect(await t.session.deliver("二", "steer")).toEqual({ handle: "dlv-1", rejected: "no_active_turn" });
    expect(await t.session.deliver("一", "turn")).toEqual({ handle: "dlv-2" });
    expect(await t.session.deliver("三", "turn")).toEqual({ handle: "dlv-3", rejected: "turn_active" });
    expect(await t.session.deliver("四", "steer")).toEqual({ handle: "dlv-4", rejected: "not_steerable" });
    expect(t.codex.request("turn/steer").params).toMatchObject({ expectedTurnId: "turn_1" });
    t.n("item/completed", { item: { type: "userMessage", id: "u1", content: [{ type: "text", text: "一" }] } });
    t.n("item/completed", { item: { type: "userMessage", id: "u2", content: [{ type: "text", text: "别处来的" }] } });
    t.codex.push({ id: 90, method: "item/commandExecution/requestApproval", params: { threadId: "thr_1", turnId: "turn_1", itemId: "c1", command: "ls /" } });
    t.n("item/started", { item: { type: "commandExecution", id: "c1", command: "ls /" } });
    t.n("item/started", { item: mcp("inProgress", null) });
    t.n("item/completed", { item: mcp("completed", { content: [{ type: "text", text: "好" }] }) });
    const beforeUsage = t.events.length;
    t.n("thread/tokenUsage/updated", usage(30_000, 30_200));
    t.n("thread/tokenUsage/updated", { ...usage(30_000, 31_000), turnId: "turn_old" });
    t.n("turn/completed", { turn: { id: "turn_1", status: "completed", error: null, items: [] } });
    expect(t.codex.sent).toContainEqual({ id: 90, result: { decision: "decline" } });
    expect(t.events.slice(0, beforeUsage).map((e) => (e.type === "item" ? `item:${e.item.kind}` : e.type))).toEqual(["turn.started", "delivered", "item:user", "item:builtin_tool", "item:tool_call"]);
    expect(t.events).toEqual([
      { type: "turn.started" },
      { type: "delivered", handle: "dlv-2" },
      { type: "item", item: { kind: "user", nativeId: "u2", text: "别处来的", tool: null, data: null } },
      { type: "item", item: { kind: "builtin_tool", nativeId: "c1", text: "ls /", tool: "item/commandExecution/requestApproval", data: { threadId: "thr_1", turnId: "turn_1", itemId: "c1", command: "ls /" } } },
      { type: "item", item: { kind: "tool_call", nativeId: "m1", text: null, tool: "capabilities", data: { a: 1 } } },
      { type: "usage", quality: "exact", contextTokens: 30_200, inputTokens: 30_000, outputTokens: 200, cacheReadTokens: 28_000, cacheWriteTokens: null, window: 258_400, autoCompactLimit: 232_560 },
      { type: "item", item: { kind: "tool_result", nativeId: "m1", text: null, tool: "capabilities", data: { content: "好", isError: false } } },
      { type: "usage", quality: "replay", contextTokens: 31_000, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, window: 258_400, autoCompactLimit: 232_560 },
      { type: "turn.ended", status: "completed", errorKind: null, message: null },
    ]);
    expect(await t.session.contextUsage()).toEqual({ contextTokens: 31_000, window: 258_400, autoCompactLimit: 232_560 });
    // 一轮结束后插话：不发请求，直接拒绝。
    const steers = t.codex.methods().filter((m) => m === "turn/steer").length;
    expect(await t.session.deliver("五", "steer")).toMatchObject({ rejected: "no_active_turn" });
    expect(t.codex.methods().filter((m) => m === "turn/steer")).toHaveLength(steers);
  });

  it("普通额度也上报，百分比到 100 不触发暂停，重复的到限消息仅通知一次", async () => {
    const t = await opened();
    const quota = (usedPercent: number, rateLimitReachedType: string | null) => t.n("account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent, resetsAt: 200 }, secondary: null, rateLimitReachedType },
    });
    quota(42, null);
    quota(100, null);
    quota(100, "workspace_member_usage_limit_reached");
    quota(100, "workspace_member_usage_limit_reached");
    const resetsAt = "1970-01-01T00:03:20.000Z";
    const raw = (usedPercent: number, rateLimitReachedType: string | null) => ({ primary: { usedPercent, resetsAt: 200 }, secondary: null, rateLimitReachedType });
    expect(t.events).toEqual([
      { type: "account.updated", usedPercent: 42, resetsAt, raw: raw(42, null) },
      { type: "account.updated", usedPercent: 100, resetsAt, raw: raw(100, null) },
      { type: "account.updated", usedPercent: 100, resetsAt, raw: raw(100, "workspace_member_usage_limit_reached") },
      { type: "limit.reached", resetsAt },
      { type: "account.updated", usedPercent: 100, resetsAt, raw: raw(100, "workspace_member_usage_limit_reached") },
    ]);
    await t.session.close();
  });
  it("quota raw keeps both windows, strips labels and private provider fields", async () => {
    const t = await opened();
    const primary = { usedPercent: 23, windowDurationMins: 300, resetsAt: 1_800_000_000 };
    const secondary = { usedPercent: 80, windowDurationMins: 10080, resetsAt: 1_800_100_000 };
    t.n("account/rateLimits/updated", { rateLimits: { primary, secondary, rateLimitReachedType: null, email: "private@example.com", limitName: "private", planType: "pro" } });
    expect(t.events).toEqual([{ type: "account.updated", usedPercent: 80, resetsAt: "2027-01-16T11:46:40.000Z", raw: { primary, secondary, rateLimitReachedType: null } }]);
    await t.session.close();
  });
  it("额度用完（usageLimitExceeded）推 limit.reached 再推 turn.ended；进程自己退出推 exited，原因是最后一行 stderr", async () => {
    const t = await opened();
    await t.session.deliver("一", "turn");
    t.n("turn/completed", { turn: { id: "turn_1", status: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null }, items: [] } });
    expect(t.events.slice(1)).toEqual([
      { type: "limit.reached", resetsAt: null },
      { type: "turn.ended", status: "failed", errorKind: "usage_limit", message: "You've hit your usage limit." },
    ]);
    t.codex.stderr("note\npanic: boom\n");
    t.codex.exit(101);
    await expect.poll(() => t.events.at(-1)).toEqual({ type: "exited", code: 101, reason: "panic: boom" });
  });
  it("OpenDots 让它压缩：thread/compact/start，那一轮的压缩记 by=opendots（压缩前是上一个真实读数、压缩后是估计的）；对方自己在一轮里压缩记 by=brain", async () => {
    let turns = 0;
    const t = await opened({ "turn/start": () => ({ turn: { id: `turn_${++turns}` } }), "thread/compact/start": () => ({}) });
    const kinds = () => t.events.map((e) => (e.type === "item" ? `item:${e.item.kind}` : e.type));
    await t.session.deliver("一", "turn");
    t.n("thread/tokenUsage/updated", usage(30_000, 30_200));
    t.n("turn/completed", { turn: { id: "turn_1", status: "completed", error: null, items: [] } });
    t.events.splice(0);
    await t.session.compact("要求", "补发");
    expect(t.codex.request("thread/compact/start").params).toEqual({ threadId: "thr_1" });
    t.n("turn/started", { turn: { id: "turn_c" } });
    t.n("item/started", { turnId: "turn_c", item: { type: "contextCompaction", id: "cc1" } });
    t.n("thread/tokenUsage/updated", { ...usage(0, 9_000), turnId: "turn_c" });
    t.n("item/completed", { turnId: "turn_c", item: { type: "contextCompaction", id: "cc1" } });
    t.n("turn/completed", { turn: { id: "turn_c", status: "completed", error: null, items: [] } });
    expect(kinds()).toEqual(["turn.started", "usage", "item:compaction", "compaction", "turn.ended"]);
    expect(t.events[1]).toMatchObject({ type: "usage", quality: "estimate", contextTokens: 9_000, inputTokens: null });
    expect(t.events[3]).toEqual({ type: "compaction", by: "opendots", ok: true, preTokens: 30_200, postTokensEstimate: 9_000 });
    t.events.splice(0);
    await t.session.deliver("二", "turn");
    t.n("item/started", { turnId: "turn_2", item: { type: "contextCompaction", id: "cc2" } });
    t.n("item/completed", { turnId: "turn_2", item: { type: "contextCompaction", id: "cc2" } });
    expect(t.events.find((e) => e.type === "compaction")).toMatchObject({ by: "brain", ok: true });
  });

  it("对账：userMessages 翻页读出线程里的全部用户消息", async () => {
    const t = await opened({
      "thread/turns/list": (p) =>
        p.cursor === null
          ? { data: [{ id: "t1", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "一" }, { type: "text", text: "二" }] }, { type: "agentMessage", id: "a1", text: "好" }] }], nextCursor: "c2" }
          : { data: [{ id: "t2", items: [{ type: "userMessage", id: "u2", content: [{ type: "text", text: "三" }] }] }], nextCursor: null },
    });
    expect(await t.session.userMessages!()).toEqual(["一\n二", "三"]);
    expect(t.codex.sent.filter((f) => f.method === "thread/turns/list").map((f) => f.params!.cursor)).toEqual([null, "c2"]);
  });

  it("一次性摘要（3.9）：临时线程 ephemeral、不挂 OpenDots 的 MCP，自检 MCP 全关，返回最后一段文字，结束后退订临时线程", async () => {
    const t = await opened({
      "thread/start": (p) => (p.ephemeral ? THREAD("thr_tmp") : THREAD("thr_1")),
      "mcpServerStatus/list": (p) => (p.threadId === "thr_tmp" ? { data: [status("github", "disabled")], nextCursor: null } : STATUSES),
      "turn/start": (p, later) => {
        if (p.threadId !== "thr_tmp") return { turn: { id: "turn_1" } };
        later({ method: "item/completed", params: { threadId: "thr_tmp", turnId: "turn_s", item: { type: "agentMessage", id: "a1", text: "摘要正文" } } });
        later({ method: "turn/completed", params: { threadId: "thr_tmp", turn: { id: "turn_s", status: "completed", error: null, items: [] } } });
        return { turn: { id: "turn_s" } };
      },
    });
    expect(await t.session.summarize({ systemPrompt: "SUMMARY", prompt: "请总结", model: null, effort: null })).toBe("摘要正文");
    const start = t.codex.sent.filter((f) => f.method === "thread/start").at(-1)!;
    expect(start.params).toMatchObject({ ephemeral: true, developerInstructions: "SUMMARY" });
    expect(start.params!.config).toMatchObject({ mcp_servers: { github: { enabled: false } } });
    expect(start.params!.config).not.toHaveProperty("mcp_servers.opendots_dot");
    expect(t.codex.sent.filter((f) => f.method === "thread/unsubscribe").map((f) => f.params!.threadId)).toEqual(["thr_tmp"]);
    // 临时线程里的事不推给运行时。
    expect(t.events).toEqual([]);
  });

  // A-LOCK-1：代码模式的 exec 在 0.169.0 上不出任何条目，只能按采样边界间接看。下面的通知顺序照离线的真 codex 0.169.0 抓到的写
  // （testkit/e2e/m5-checks/codex/dot-driver-real.ts 在真 codex 上跑同样几种轮次）。
  describe("看不见的工具：一次采样没有文字、没有 Dot 工具，后面又采样了一次，推断出 builtin_tool", () => {
    type Step = "user" | "steer" | "answer" | "reasoning" | "mcp" | "mcpStart" | "mcpEnd" | "usage" | "estimate" | "retry" | "compaction" | "command";
    async function turns(script: Step[][]) {
      let turnNo = 0;
      const t = await opened({ "turn/start": () => ({ turn: { id: `turn_${++turnNo}` } }) });
      const perTurn: string[][] = [];
      for (const [i, steps] of script.entries()) {
        const turnId = `turn_${i + 1}`;
        const n = (method: string, params: object) => t.codex.push({ method, params: { threadId: "thr_1", turnId, ...params } });
        t.events.splice(0);
        await t.session.deliver(`第 ${i + 1} 轮`, "turn");
        steps.forEach((s, k) => {
          const id = `${s}_${k}`;
          const both = (item: object) => (n("item/started", { item }), n("item/completed", { item }));
          if (s === "user") both({ type: "userMessage", id, content: [{ type: "text", text: `第 ${i + 1} 轮` }] });
          else if (s === "steer") both({ type: "userMessage", id, content: [{ type: "text", text: "插话" }] });
          else if (s === "answer") both({ type: "agentMessage", id, text: "好" });
          else if (s === "reasoning") both({ type: "reasoning", id, summary: ["想"], content: [] });
          else if (s === "mcp") both({ type: "mcpToolCall", id, server: "opendots_dot", tool: "capabilities", arguments: {}, status: "completed", result: { content: [] }, error: null });
          // 慢工具：开始在这次采样的读数之前，完成在读数之后（同一个编号）。
          else if (s === "mcpStart" || s === "mcpEnd") {
            const item = { type: "mcpToolCall", id: `slow_${i}`, server: "opendots_dot", tool: "capabilities", arguments: {}, status: s === "mcpStart" ? "inProgress" : "completed", result: s === "mcpStart" ? null : { content: [] }, error: null };
            n(s === "mcpStart" ? "item/started" : "item/completed", { item });
          }
          else if (s === "command") both({ type: "commandExecution", id, command: "ls" });
          else if (s === "compaction") both({ type: "contextCompaction", id });
          else if (s === "usage") n("thread/tokenUsage/updated", usage(30_000 + k, 30_200 + k));
          else if (s === "estimate") n("thread/tokenUsage/updated", usage(0, 9_000));
          else n("error", { error: { message: "stream disconnected", codexErrorInfo: null, additionalDetails: null }, willRetry: true });
        });
        n("turn/completed", { turn: { id: turnId, status: "completed", error: null, items: [] } });
        perTurn.push(t.events.map((e) => (e.type === "item" ? `item:${e.item.kind}${e.item.kind === "builtin_tool" ? `:${String(e.item.tool)}` : ""}` : e.type)));
      }
      return { ...t, perTurn };
    }
    const unseen = (kinds: string[]) => kinds.filter((k) => k === `item:builtin_tool:${UNSEEN_TOOL}`).length;

    it("exec（真 codex：这次采样什么条目都没有，只有读数）：在下一次采样的文字条目开始时推，tool 是 unseen_tool，nativeId 为 null，每轮一次", async () => {
      const t = await turns([
        ["user", "usage", "answer", "usage"],
        ["user", "reasoning", "usage", "reasoning", "answer", "usage"],
        ["user", "usage", "mcp", "usage", "answer", "usage"],
        ["user", "usage", "usage", "answer", "usage"],
        // 慢的 Dot 工具（完成落在下一次采样里）之后紧跟一次看不见的：慢工具的完成不替下一次采样解释。
        ["user", "mcpStart", "usage", "mcpEnd", "usage", "answer", "usage"],
      ]);
      expect(t.perTurn[0]).toEqual(["turn.started", "delivered", "usage", `item:builtin_tool:${UNSEEN_TOOL}`, "item:assistant_text", "usage", "turn.ended"]);
      expect(t.perTurn[1]).toEqual(["turn.started", "delivered", "item:reasoning", "usage", `item:builtin_tool:${UNSEEN_TOOL}`, "item:reasoning", "item:assistant_text", "usage", "turn.ended"]);
      // exec 之后紧跟一次只调 Dot 工具的采样：那个工具当作上一次采样的（晚开始），再下一次采样时才看出来。
      expect(unseen(t.perTurn[2]!)).toBe(1);
      // 连着两次都看不见：第二条读数时推，只推一次。
      expect(t.perTurn[3]).toEqual(["turn.started", "delivered", "usage", `item:builtin_tool:${UNSEEN_TOOL}`, "usage", "item:assistant_text", "usage", "turn.ended"]);
      expect(unseen(t.perTurn[4]!)).toBe(1);
      const ev = t.events.find((e) => e.type === "item" && e.item.kind === "builtin_tool");
      expect(ev).toEqual({ type: "item", item: { kind: "builtin_tool", nativeId: null, text: expect.stringContaining("exec"), tool: UNSEEN_TOOL, data: { inferred: true, turnId: "turn_5" } } });
    });

    it("不误报：普通对话、带推理的、调 Dot 工具的、先说一句再调 Dot 工具的轮次；最后一次采样没有文字就结束的轮次，下一轮也不带过去", async () => {
      const t = await turns([
        ["user", "answer", "usage"],
        ["user", "reasoning", "answer", "usage"],
        ["user", "mcp", "usage", "answer", "usage"],
        ["user", "reasoning", "mcp", "usage", "reasoning", "answer", "usage"],
        ["user", "answer", "mcp", "usage", "answer", "usage"],
        ["user", "reasoning", "usage"],
        ["user", "answer", "usage"],
        ["user", "mcpStart", "usage", "mcpEnd", "answer", "usage"],
      ]);
      for (const kinds of t.perTurn) expect(kinds.filter((k) => k.startsWith("item:builtin_tool"))).toEqual([]);
    });

    it("不算后续采样：重试（error 带 willRetry）、插话补进来的输入、Dot 工具晚开始、压缩（一轮中和一轮开头）；这一轮已经推过看得见的自带工具就不再推断", async () => {
      const t = await turns([
        ["user", "usage", "retry", "answer", "usage"],
        ["user", "reasoning", "usage", "steer", "answer", "usage"],
        ["user", "usage", "mcp", "answer", "usage"],
        ["user", "mcp", "usage", "compaction", "estimate", "answer", "usage"],
        ["compaction", "estimate", "user", "answer", "usage"],
        ["user", "command", "usage", "answer", "usage"],
      ]);
      for (const kinds of t.perTurn.slice(0, 5)) expect(unseen(kinds)).toBe(0);
      expect(t.perTurn[5]!.filter((k) => k.startsWith("item:builtin_tool"))).toEqual(["item:builtin_tool:commandExecution"]);
    });

    it("一次性摘要的临时线程：同样看出来就打断那一轮，摘要失败", async () => {
      const tmp = (method: string, params: object) => ({ method, params: { threadId: "thr_tmp", turnId: "turn_s", ...params } });
      const t = await opened({
        "thread/start": (p) => (p.ephemeral ? THREAD("thr_tmp") : THREAD("thr_1")),
        "mcpServerStatus/list": (p) => (p.threadId === "thr_tmp" ? { data: [status("github", "disabled")], nextCursor: null } : STATUSES),
        "turn/interrupt": () => ({}),
        "turn/start": (p, later) => {
          if (p.threadId !== "thr_tmp") return { turn: { id: "turn_1" } };
          later(tmp("item/completed", { item: { type: "userMessage", id: "u1", content: [{ type: "text", text: "请总结" }] } }));
          later(tmp("thread/tokenUsage/updated", usage(5_000, 5_100)));
          later(tmp("item/completed", { item: { type: "agentMessage", id: "a1", text: "摘要正文" } }));
          later(tmp("thread/tokenUsage/updated", usage(5_200, 5_300)));
          later(tmp("turn/completed", { turn: { id: "turn_s", status: "completed", error: null, items: [] } }));
          return { turn: { id: "turn_s" } };
        },
      });
      await expect(t.session.summarize({ systemPrompt: "SUMMARY", prompt: "请总结", model: null, effort: null })).rejects.toThrow(`一次性摘要的临时线程里调用了自带工具 ${UNSEEN_TOOL}`);
      expect(t.codex.sent.filter((f) => f.method === "turn/interrupt").map((f) => f.params)).toEqual([{ threadId: "thr_tmp", turnId: "turn_s" }]);
      expect(t.events).toEqual([]);
    });
  });
});

describe("Codex 的 Dot 驱动：不开会话的一次性摘要（恢复失败时，m5-spec 2.12 第 2 步、3.9；A 块收尾）", () => {
  const DETACHED = { dotId: "dot_1", sessionId: "dss_1", model: null, effort: null, dirs: INPUT.dirs };
  const ASK = { systemPrompt: "SUMMARY", prompt: "请总结", model: null, effort: null };
  /** 临时线程上那一轮：回一段文字、结束。 */
  const summaryTurn = (text = "摘要正文"): Handlers => ({
    "thread/start": () => THREAD("thr_tmp"),
    "mcpServerStatus/list": () => ({ data: [status("github", "disabled")], nextCursor: null }),
    "turn/start": (_p, later) => {
      later({ method: "item/completed", params: { threadId: "thr_tmp", turnId: "turn_s", item: { type: "agentMessage", id: "a1", text } } });
      later({ method: "turn/completed", params: { threadId: "thr_tmp", turn: { id: "turn_s", status: "completed", error: null, items: [] } } });
      return { turn: { id: "turn_s" } };
    },
  });

  it("起短命的 app-server（--disable plugins），握手、读配置、按模型核对，开临时线程（ephemeral、不挂 OpenDots 的 MCP、你的 MCP 全关、模型目录），返回文字，退订、结束进程", async () => {
    const t = setup(handlers(summaryTurn()));
    expect(t.driver.capabilities.summary).toBe("temp_thread");
    expect(await t.driver.summarize!(DETACHED, ASK)).toBe("摘要正文");
    expect(t.codex.spawned).toHaveLength(1);
    expect(t.codex.spawned[0]).toMatchObject({ owner: { kind: "dot", id: "dot_1" }, cwd: "/d/work", env: { TMPDIR: "/d/tmp" } });
    expect(t.codex.spawned[0]!.args.join(" ")).toContain("--disable plugins");
    const calls = t.codex.methods().filter((m) => m !== "initialized");
    expect(calls).toEqual(["initialize", "config/read", "thread/start", "mcpServerStatus/list", "turn/start", "thread/unsubscribe"]);
    // 按 Dot 要用的模型核对（没选用 Codex 配置里的默认模型）
    expect(t.checks).toEqual([{ version: "0.169.0", model: "gpt-5.5", fingerprint: CHECK.configFingerprint, force: false }]);
    const start = t.codex.request("thread/start").params!;
    expect(start).toMatchObject({ ephemeral: true, developerInstructions: "SUMMARY", approvalPolicy: "untrusted", cwd: "/d/work" });
    expect(start.config).toMatchObject({ mcp_servers: { github: { enabled: false } }, model_catalog_json: "/d/catalog/0.169.0.json", default_permissions: "opendots_dot" });
    expect(start.config).not.toHaveProperty("mcp_servers.opendots_dot");
    expect(t.codex.request("turn/start").params).toMatchObject({ threadId: "thr_tmp" });
    expect(t.codex.request("thread/unsubscribe").params).toEqual({ threadId: "thr_tmp" });
    expect(t.codex.terminated).toEqual(["proc_1"]);
  });

  it("核对没过（没勾退路）：不开临时线程；勾了退路、多出了自带工具的照样做；核对没跑成的勾了也不做。都结束进程", async () => {
    const extra = { ...CHECK, ok: false, message: "多出来的工具：exec", failure: "extra_tools" as const, extraTools: ["exec"] };
    const bad = setup(handlers(summaryTurn()), { check: () => extra });
    await expect(bad.driver.summarize!(DETACHED, ASK)).rejects.toThrow("Codex 的一次性摘要失败：Codex 0.169.0 的自带工具关不干净：exec");
    expect(bad.codex.methods()).not.toContain("thread/start");
    expect(bad.codex.terminated).toEqual(["proc_1"]);

    const ack = setup(handlers(summaryTurn()), { check: () => extra });
    expect(await ack.driver.summarize!({ ...DETACHED, readOnlyFallback: true }, ASK)).toBe("摘要正文");

    const notRun = setup(handlers(summaryTurn()), { check: () => ({ ...CHECK, ok: false, message: "核对超时（120000 毫秒）", failure: "not_run" as const }) });
    await expect(notRun.driver.summarize!({ ...DETACHED, readOnlyFallback: true }, ASK)).rejects.toThrow("没核对成");
    expect(notRun.codex.methods()).not.toContain("thread/start");
    expect(notRun.codex.terminated).toEqual(["proc_1"]);
  });

  it("临时线程自检不过（你的 MCP 服务没关掉）：不发提示词，退订临时线程，结束进程", async () => {
    const t = setup(handlers({ ...summaryTurn(), "mcpServerStatus/list": () => ({ data: [status("github", "connected", ["create_issue"])], nextCursor: null }) }));
    await expect(t.driver.summarize!(DETACHED, ASK)).rejects.toThrow("一次性摘要的临时线程自检没通过：MCP 服务 github 没关掉");
    expect(t.codex.methods()).not.toContain("turn/start");
    expect(t.codex.request("thread/unsubscribe").params).toEqual({ threadId: "thr_tmp" });
    expect(t.codex.terminated).toEqual(["proc_1"]);
  });

  it("这一轮一直不结束：到 summaryTimeoutMs 放弃，结束进程；还不知道版本的不起进程", async () => {
    const t = setup(handlers({ ...summaryTurn(), "turn/start": () => ({ turn: { id: "turn_s" } }), "turn/interrupt": () => ({}) }), { summaryTimeoutMs: 30 });
    await expect(t.driver.summarize!(DETACHED, ASK)).rejects.toThrow("一次性摘要超时（30 毫秒）");
    expect(t.codex.terminated).toEqual(["proc_1"]);

    const noVersion = setup(handlers(summaryTurn()), { version: null });
    await expect(noVersion.driver.summarize!(DETACHED, ASK)).rejects.toThrow("Codex 的一次性摘要没有做：还不知道 Codex 的版本");
    expect(noVersion.codex.spawned).toEqual([]);
  });

  it("整体审查 M5W：这一轮跑着时运行时取消（signal，Dot 暂停等）→ 马上 reject，结束短命的 app-server；已经取消的不起进程", async () => {
    let started!: () => void;
    const turnStarted = new Promise<void>((r) => (started = r));
    const t = setup(
      handlers({
        ...summaryTurn(),
        "turn/start": () => {
          started();
          return { turn: { id: "turn_s" } };
        },
        "turn/interrupt": () => ({}),
      }),
    );
    const ac = new AbortController();
    const done = t.driver.summarize!(DETACHED, { ...ASK, signal: ac.signal }).catch((e: unknown) => e);
    await turnStarted;
    expect(t.codex.terminated).toEqual([]);
    ac.abort();
    const e = await done;
    expect((e as Error).message).toContain("一次性摘要取消了");
    expect(t.codex.terminated).toEqual(["proc_1"]);

    const pre = new AbortController();
    pre.abort();
    const early = setup(handlers(summaryTurn()));
    await expect(early.driver.summarize!(DETACHED, { ...ASK, signal: pre.signal })).rejects.toThrow("一次性摘要取消了");
    expect(early.codex.spawned).toEqual([]);
  });
});
