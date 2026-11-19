// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 当 Dot 的大脑的驱动（m5-spec 3.2–3.8、3.10、3.11）：打开的先后、开线程前的配置检查和 dotToolCheck、
// 开线程后自检的三项、恢复失败、花费来源；运行中的送达、插话拒绝、审批一律拒绝推 builtin_tool、Dot 工具的结果
// 等读数之后推、读数的质量、额度用完、进程退出。进程换成进程内的假 app-server：不起进程、不调模型、不碰 ~/.codex。
import { describe, expect, it } from "vitest";
import type { DotBrainEvent, DotBrainOpenInput, DotToolCheck, ManagedChild, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { dotConfigFingerprint } from "./dot-config.ts";
import { CODEX_DOT_CAPABILITIES, CodexDotOpenError, createCodexDotDriver, type CodexDotDriverDeps, type DotToolCheckRequest } from "./dot-driver.ts";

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
const status = (name: string, runtimeStatus: string, tools: string[] = [], toolsError: string | null = null) => ({ name, runtimeStatus, tools: Object.fromEntries(tools.map((t) => [t, {}])), toolsError });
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
  it("--disable plugins、归 Dot、TMPDIR；initialize→config/read→核对→thread/start（模型目录、阈值、你的服务关）→等 opendots_dot 连上→account/read", async () => {
    let polls = 0;
    const t = setup(handlers({ "mcpServerStatus/list": () => (++polls === 1 ? { data: [status("opendots_dot", "starting")], nextCursor: null } : STATUSES) }));
    const { session, result } = await t.driver.open(INPUT);
    expect(t.codex.spawned[0]).toMatchObject({
      owner: { kind: "dot", id: "dot_1" },
      command: "/opt/codex",
      args: ["app-server", "--disable", "plugins"],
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
    expect(result.selfCheck.message).toContain("你在 Codex 里配的 MCP 服务 github 关不掉");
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
    expect(params).toMatchObject({
      approvalPolicy: "untrusted",
      config: { default_permissions: "opendots_dot", permissions: { opendots_dot: { extends: ":read-only", filesystem: { "/": "deny" }, network: { enabled: false } } } },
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
});
