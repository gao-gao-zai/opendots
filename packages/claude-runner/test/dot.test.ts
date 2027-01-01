// SPDX-License-Identifier: MIT
// Dot 模式（m5-spec 4.2～4.11）：直接喂行给 runner，SDK 是假的，CLI 的回应照 0 核对录到的顺序模拟。
import { afterEach, describe, expect, it } from "vitest";
import { ALWAYS_DISALLOWED_TOOLS } from "../src/options.ts";
import { CLAUDE_BUILTIN_TOOLS_2_1_326, RESEED_FALLBACK_TEXT, RUNNER_ERRORS } from "../src/protocol.ts";
import type { SdkHookCallback, SdkMessage } from "../src/sdk-types.ts";
import { tick } from "./helpers.ts";
import { DOT_TOOLS, dotHarness, dotParams, lifecycle, resultMsg } from "./dot-sim.ts";

type H = ReturnType<typeof dotHarness>;
let h: H | null = null;

function harness(): H {
  h = dotHarness();
  return h;
}

afterEach(() => {
  h?.cleanup();
  h = null;
});

function hook(x: H, name: "PreCompact" | "SessionStart"): SdkHookCallback {
  const m = x.sim.q.options.hooks?.[name]?.[0];
  if (!m) throw new Error(`没有 ${name} 钩子`);
  return m.hooks[0]!;
}

const signal = (): AbortSignal => new AbortController().signal;

describe("initialize", () => {
  it("v2：features 有 dot", async () => {
    const x = harness();
    expect((await x.init()).result).toMatchObject({ protocolVersion: 2, features: ["dot", "remote", "detached_answer"] });
  });
});

describe("Dot 的 session.open", () => {
  it("query 参数照 4.3：tools 空、dontAsk、全名的 allowedTools、自带工具全禁、只挂 opendots_dot、字符串系统提示词、两个钩子", async () => {
    const x = harness();
    const r = await x.open(dotParams({ env: { PATH: "/bin", DISABLE_AUTO_COMPACT: "1", FORCE_PROMPT_CACHING_5M: "1", IS_SANDBOX: "1", CLAUDE_CODE_IDLE_THRESHOLD: "3", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } }));
    expect(r.result).toEqual({ nativeThreadId: "bbbbbbbb-2222-4222-8222-000000000001", tools: DOT_TOOLS });
    const o = x.sim.q.options;
    expect(o.cwd).toBe("/data/dots/dot_1/claude/work");
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.includePartialMessages).toBe(true);
    expect(o.tools).toEqual([]);
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.allowedTools).toEqual(DOT_TOOLS);
    for (const t of [...CLAUDE_BUILTIN_TOOLS_2_1_326, ...ALWAYS_DISALLOWED_TOOLS]) expect(o.disallowedTools).toContain(t);
    expect(o.disallowedTools.slice(0, 2)).toEqual(["Bash", "Read"]);
    expect(new Set(o.disallowedTools).size).toBe(o.disallowedTools.length);
    expect(o.canUseTool).toBeUndefined();
    expect(o.mcpServers).toEqual({
      opendots_dot: { type: "http", url: "http://127.0.0.1:5000/dot-mcp", headers: { Authorization: "Bearer tok-dot" }, alwaysLoad: true, timeout: 120_000 },
    });
    expect(o.mcpServersDelivery).toBe("initialize");
    expect(o.systemPrompt).toBe("你是 Dot。");
    expect(o.settings).toEqual({ autoMemoryEnabled: false });
    expect(o.skills).toEqual([]);
    expect(o.hooks?.PreCompact).toHaveLength(1);
    expect(o.hooks?.SessionStart?.[0]?.matcher).toBe("compact");
    expect(o.sessionId).toBe("bbbbbbbb-2222-4222-8222-000000000001");
    expect(o.resume).toBeUndefined();
    expect(o.model).toBe("claude-sonnet-5-5");
    expect(o.effort).toBe("high");
    expect(o.persistSession).toBeUndefined();
    // 环境变量：M4 的白名单加两个禁用变量和 1 小时缓存，去掉会关压缩、盖过缓存的
    expect(o.env).toMatchObject({
      CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
      CLAUDE_CONFIG_DIR: "/data/dots/dot_1/claude/config",
      ANTHROPIC_API_KEY: "tok-proxy",
      TMPDIR: "/data/dots/dot_1/claude/tmp",
    });
    for (const k of ["DISABLE_AUTO_COMPACT", "FORCE_PROMPT_CACHING_5M", "IS_SANDBOX", "CLAUDE_CODE_IDLE_THRESHOLD"]) expect(o.env[k]).toBeUndefined();
    // 推了一条不发请求的核对消息，带 client_composed；它的 result 吞掉，不发任何事件
    expect(x.sim.q.pushed).toEqual([
      expect.objectContaining({ shouldQuery: false, client_composed: true, message: { role: "user", content: "（OpenDots：会话已打开）" } }),
    ]);
    expect(x.events()).toEqual([]);
    expect(x.exits).toEqual([]);
  });

  it("恢复：传 resume，不传 sessionId；参数照样整套重传", async () => {
    const x = harness();
    const r = await x.open(dotParams({ sessionId: null, resume: { nativeThreadId: "sess-old" } }));
    expect(r.result).toMatchObject({ nativeThreadId: "sess-old" });
    expect(x.sim.q.options.resume).toBe("sess-old");
    expect(x.sim.q.options.sessionId).toBeUndefined();
    expect(x.sim.q.options.tools).toEqual([]);
  });

  it("init 里多了工具 → dot_tools_not_locked，关掉 query，回完错就退出", async () => {
    const x = harness();
    x.sim.silentInit = { tools: [...DOT_TOOLS, "Bash"] };
    const r = await x.open();
    expect(r.error?.code).toBe(RUNNER_ERRORS.dotToolsNotLocked);
    expect(r.error?.message).toContain("Bash");
    expect(r.error?.data).toEqual({ code: "dot_tools_not_locked", tools: [...DOT_TOOLS, "Bash"] });
    expect(x.sim.q.closed).toBe(true);
    expect(x.exits).toEqual([1]);
  });

  it("权限模式不是 dontAsk、init 没有工具清单 → dot_tools_not_locked", async () => {
    const x = harness();
    x.sim.silentInit = { permissionMode: "default" };
    expect((await x.open()).error?.code).toBe(RUNNER_ERRORS.dotToolsNotLocked);
    expect(x.exits).toEqual([1]);
    x.cleanup();
    const y = harness();
    y.sim.silentInit = { tools: "Bash" };
    expect((await y.open()).error?.code).toBe(RUNNER_ERRORS.dotToolsNotLocked);
  });

  it("opendots_dot 没连上 → mcp_not_connected，退出", async () => {
    const x = harness();
    x.sim.silentInit = { mcp: "failed" };
    const r = await x.open();
    expect(r.error?.code).toBe(RUNNER_ERRORS.mcpNotConnected);
    expect(r.error?.message).toContain("failed");
    expect(x.exits).toEqual([1]);
  });

  it("恢复的会话找不到 → sessionNotFound，runner 不退出，可以用同一个编号新开", async () => {
    const x = harness();
    x.sdk.onQuery = ((orig) => (q) => {
      orig?.(q);
      if (q.options.resume) {
        q.initError = new Error("Claude Code process exited with code 1");
        q.options.stderr?.("No conversation found with session ID: sess-gone\n");
      }
    })(x.sdk.onQuery);
    const r = await x.open(dotParams({ sessionId: null, resume: { nativeThreadId: "sess-gone" } }));
    expect(r.error?.code).toBe(RUNNER_ERRORS.sessionNotFound);
    expect(x.exits).toEqual([]);
    const again = await x.call("session.open", dotParams({ sessionId: "sess-gone", resume: null }));
    expect(again.result).toMatchObject({ nativeThreadId: "sess-gone" });
    expect(x.sim.q.options.sessionId).toBe("sess-gone");
  });

  it("CLI 起不来（不是找不到会话）→ openFailed", async () => {
    const x = harness();
    x.sdk.onQuery = ((orig) => (q) => {
      orig?.(q);
      q.initError = new Error("spawn ENOENT");
    })(x.sdk.onQuery);
    const r = await x.open(dotParams({ sessionId: null, resume: { nativeThreadId: "sess-x" } }));
    expect(r.error?.code).toBe(RUNNER_ERRORS.openFailed);
    expect(x.exits).toEqual([]);
  });

  it("参数不对一律 invalidParams：Agent 的那几项、两个 MCP、不是全名的工具、缓存时长写法、role", async () => {
    const x = harness();
    await x.init();
    const bad = async (p: unknown): Promise<number | undefined> => (await x.call("session.open", p)).error?.code;
    expect(await bad({ ...dotParams(), preset: "ask" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await bad({ ...dotParams(), network: false })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await bad({ ...dotParams(), denyRead: ["/x"] })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await bad({ ...dotParams(), developerInstructions: "x" })).toBe(RUNNER_ERRORS.invalidParams);
    const two = dotParams();
    two.mcpServers.push({ name: "other", url: "http://x", bearerToken: "t" });
    expect(await bad(two)).toBe(RUNNER_ERRORS.invalidParams);
    expect(await bad(dotParams({ mcpServers: [{ name: "opendots", url: "http://x", bearerToken: "t" }] }))).toBe(RUNNER_ERRORS.invalidParams);
    expect(await bad(dotParams({}, { allowedTools: ["Bash"] }))).toBe(RUNNER_ERRORS.invalidParams);
    expect(await bad(dotParams({}, { cacheTtl: "1H" as "1h" }))).toBe(RUNNER_ERRORS.invalidParams);
    expect(await bad(dotParams({}, { checkText: " " }))).toBe(RUNNER_ERRORS.invalidParams);
    expect(await bad({ ...dotParams(), role: "boss" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(x.sdk.queries).toHaveLength(0);
    // 空的那几项可以给
    expect((await x.call("session.open", { ...dotParams(), preset: null, denyRead: [], developerInstructions: "", stateDir: null })).result).toBeTruthy();
  });

  it("Dot 模式没有 request.respond；Agent 的会话没有 session.append", async () => {
    const x = harness();
    await x.open();
    expect((await x.call("request.respond", { requestId: "r", response: { kind: "decision", optionId: "allow" } })).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
  });
});

describe("Dot 的轮次", () => {
  it("turn.start 带 client_composed；送达、条目、按采样的用量、花费差值", async () => {
    const x = harness();
    await x.open();
    expect((await x.call("turn.start", { turnId: "t1", text: "批 1", uuid: "u1" })).result).toBeNull();
    await tick(2);
    expect(x.sim.q.pushed[1]).toMatchObject({ uuid: "u1", client_composed: true, message: { content: "批 1" } });
    expect(x.sim.q.pushed[1]?.shouldQuery).toBeUndefined();
    x.sim.begin("u1");
    x.sim.sample(
      "msg_1",
      [
        { type: "thinking", thinking: "想一想" },
        { type: "text", text: "我先看看" },
        { type: "tool_use", id: "tu_1", name: "mcp__opendots_dot__board_read", input: { scope: "all" } },
      ],
      { input: 100, output: 40, cacheRead: 1000, cacheWrite: 20 },
    );
    x.sim.toolResult("tu_1", "板子内容");
    x.sim.sample("msg_2", [{ type: "text", text: "好了" }], { input: 30, output: 5, cacheRead: 1200 });
    x.sim.end("u1", 0.25);
    await tick(3);
    const ev = x.events();
    expect(ev.map((e) => (e.type === "item" ? `item:${(e.item as { kind: string }).kind}` : e.type))).toEqual([
      "turn.started",
      "delivered",
      "item:reasoning",
      "item:assistant_text",
      "item:tool_call",
      "usage.updated",
      "item:tool_result",
      "item:assistant_text",
      "usage.updated",
      "usage.updated",
      "turn.ended",
    ]);
    expect(ev[1]).toEqual({ type: "delivered", uuid: "u1" });
    expect(ev[4]).toEqual({ type: "item", turnId: "t1", item: { kind: "tool_call", nativeId: "tu_1", text: null, tool: "board_read", data: { scope: "all" } } });
    expect(ev[5]).toMatchObject({ source: "assistant", contextTokens: 1160, inputTokens: 100, outputTokens: 40, cacheReadTokens: 1000, cacheWriteTokens: 20 });
    expect(ev[6]).toMatchObject({ item: { kind: "tool_result", nativeId: "tu_1", tool: "board_read", text: "板子内容", data: { isError: false } } });
    expect(ev[9]).toMatchObject({ source: "result", contextTokens: null, window: 200_000, costUsd: 0.75 });
    expect(ev[10]).toEqual({ type: "turn.ended", turnId: "t1", status: "completed", failure: null, costUsd: 0.25 });
    // 第二轮的花费是和第一轮结束时的差
    await x.call("turn.start", { turnId: "t2", text: "批 2", uuid: "u2" });
    x.sim.begin("u2");
    x.sim.end("u2", 0.1);
    await tick(3);
    expect(x.events().at(-1)).toMatchObject({ type: "turn.ended", turnId: "t2", costUsd: 0.1 });
  });

  it("自带工具被调用 → builtin_tool 条目（全名）", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    x.sim.sample("msg_1", [{ type: "tool_use", id: "tu_b", name: "Bash", input: { command: "ls" } }], { input: 10, output: 5 });
    await tick(2);
    expect(x.events().find((e) => e.type === "item")).toMatchObject({ item: { kind: "builtin_tool", tool: "Bash", data: { command: "ls" } } });
  });

  it("自带工具在 content_block_start 就报（参数还没流完），整块到了不再报一次；Dot 的工具照常等整块", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    const start = (id: string, name: string) =>
      x.sim.q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } } });
    x.sim.q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10 } } } });
    start("tu_b", "Read");
    start("tu_d", DOT_TOOLS[0]!);
    await tick(2);
    expect(x.events().filter((e) => e.type === "item")).toEqual([
      { type: "item", turnId: "t1", item: { kind: "builtin_tool", nativeId: "tu_b", text: null, tool: "Read", data: {} } },
    ]);
    x.sim.sample(
      "msg_1",
      [
        { type: "tool_use", id: "tu_b", name: "Read", input: { file_path: "/etc/passwd" } },
        { type: "tool_use", id: "tu_d", name: DOT_TOOLS[0], input: {} },
      ],
      { input: 10, output: 5 },
    );
    await tick(2);
    expect(x.events().filter((e) => e.type === "item").map((e) => (e.item as { kind: string }).kind)).toEqual(["builtin_tool", "tool_call"]);
  });

  it("有一轮在跑时 turn.start → turnActive；插话带 next 和 client_composed；不是这一轮的 → no_active_turn", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    expect((await x.call("turn.start", { turnId: "t2", text: "y", uuid: "u2" })).error?.code).toBe(RUNNER_ERRORS.turnActive);
    expect((await x.call("turn.steer", { turnId: "t1", text: "你的插话", uuid: "s1" })).result).toBe("steered");
    expect((await x.call("turn.steer", { turnId: "tx", text: "z", uuid: "s2" })).result).toBe("no_active_turn");
    await tick(2);
    expect(x.sim.q.pushed.at(-1)).toMatchObject({ uuid: "s1", priority: "next", client_composed: true });
    // 插话出现在 user_message_uuids 里就算送达
    x.sim.begin("u1");
    x.sim.q.emit({ type: "assistant", parent_tool_use_id: null, user_message_uuids: ["s1"], message: { id: "m", content: [] } });
    await tick(2);
    expect(x.events().filter((e) => e.type === "delivered").map((e) => e.uuid)).toEqual(["u1", "s1"]);
  });

  it("复审 B4：turn.start 漏了 text 或 uuid → invalidParams，不开这一轮、不推消息；之后正常的 turn.start 照常", async () => {
    const x = harness();
    await x.open();
    const pushed = x.sim.q.pushed.length;
    const code = async (method: string, p: unknown): Promise<number | undefined> => (await x.call(method, p)).error?.code;
    expect(await code("turn.start", { turnId: "t1" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("turn.start", { turnId: "t1", text: "批" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("turn.start", { turnId: "t1", uuid: "u1" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("turn.start", { turnId: "t1", text: "", uuid: "u1" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("turn.start", { text: "批", uuid: "u1" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("turn.start", { turnId: 1, text: "批", uuid: "u1" })).toBe(RUNNER_ERRORS.invalidParams);
    // 别的方法同样先查参数
    expect(await code("turn.steer", { turnId: "t1", text: "插话" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("turn.interrupt", {})).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("session.append", { uuid: "a1" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("session.compact", { instructions: 3 })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("session.compact", { instructions: null, reseed: ["板"] })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("hook.respond", { hookRequestId: "", text: "板" })).toBe(RUNNER_ERRORS.invalidParams);
    expect(await code("hook.respond", { hookRequestId: "h1" })).toBe(RUNNER_ERRORS.invalidParams);
    await tick(2);
    expect(x.sim.q.pushed).toHaveLength(pushed);
    expect(x.events().filter((e) => e.type === "turn.started")).toEqual([]);
    const ok = await x.call("turn.start", { turnId: "t2", text: "批", uuid: "u2" });
    expect(ok.error).toBeUndefined();
    await tick(2);
    expect(x.sim.q.pushed.at(-1)).toMatchObject({ uuid: "u2", message: { content: "批" } });
  });

  it("会话中途 init 多了工具：这一轮按失败结束，发 check.failed，关掉 query，退出", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1", { tools: [...DOT_TOOLS, "Read"] });
    await tick(3);
    const ev = x.events();
    expect(ev.at(-2)).toMatchObject({ type: "turn.ended", turnId: "t1", status: "failed", failure: { kind: "other" } });
    expect(String((ev.at(-2)!.failure as { message: string }).message)).toMatch(/^dot_tools_not_locked：/);
    expect(ev.at(-1)).toMatchObject({ type: "check.failed", code: "dot_tools_not_locked", tools: [...DOT_TOOLS, "Read"] });
    expect(x.sim.q.closed).toBe(true);
    expect(x.exits).toEqual([1]);
  });

  it("会话中途 opendots_dot 断开了：同样先结束这一轮，check.failed 的 code 是 mcp_not_connected，退出", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1", { mcp: "failed" });
    await tick(3);
    const ev = x.events();
    expect(ev.at(-2)).toMatchObject({ type: "turn.ended", turnId: "t1", status: "failed", failure: { kind: "other" } });
    expect(String((ev.at(-2)!.failure as { message: string }).message)).toMatch(/^mcp_not_connected：/);
    expect(ev.at(-1)).toMatchObject({ type: "check.failed", code: "mcp_not_connected" });
    expect(x.exits).toEqual([1]);
  });

  it("CLI 意外退出 → runner 退出 1", async () => {
    const x = harness();
    await x.open();
    x.sim.q.end(new Error("boom"));
    await tick(3);
    expect(x.exits).toEqual([1]);
  });

  it("中断：interrupt()，这一轮按 interrupted 结束，超时计时器清掉", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    await tick(2);
    expect((await x.call("turn.interrupt", { turnId: "t1" })).result).toBeNull();
    expect(x.sim.q.interruptCalls).toHaveLength(1);
    x.sim.end("u1", 0, { terminal_reason: "aborted_streaming" });
    await tick(3);
    expect(x.events().at(-1)).toMatchObject({ type: "turn.ended", status: "interrupted", failure: null });
    expect(x.timers.pending.size).toBe(0);
    expect(x.exits).toEqual([]);
  });

  it("中断后 10 秒这一轮还没结束 → runner 退出 1", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    await tick(2);
    await x.call("turn.interrupt", { turnId: "t1" });
    x.timers.fireAll();
    expect(x.exits).toEqual([1]);
  });
});

describe("出错", () => {
  it("花费上限的 402 → budget，不当成额度用完", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    x.sim.q.emit({ type: "assistant", parent_tool_use_id: null, error: "unknown", message: { id: "e1", content: [{ type: "text", text: "API Error: 402 opendots_budget_cap: this Dot reached its spending cap for today." }] } });
    x.sim.end("u1", 0, { subtype: "success", is_error: true, terminal_reason: "api_error", api_error_status: 402, api_error_type: "billing_error", result: "API Error: 402 opendots_budget_cap: this Dot reached its spending cap for today." });
    await tick(3);
    const ev = x.events();
    expect(ev.some((e) => e.type === "limit.reached")).toBe(false);
    expect(ev.at(-1)).toMatchObject({ type: "turn.ended", status: "failed", failure: { kind: "budget" } });
  });

  it("没有前缀的 402 → usage_limit；订阅登录被限流 → 先 limit.reached（带恢复时间）再 turn.ended", async () => {
    const x = harness();
    await x.open(dotParams({ auth: "subscription", modelApi: null }));
    expect(Object.keys(x.sim.q.options.env).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([]);
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    x.sim.q.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000 } });
    x.sim.q.emit({ type: "assistant", parent_tool_use_id: null, error: "rate_limit", message: { id: "e1", content: [{ type: "text", text: "limit" }] } });
    x.sim.end("u1", 0, { is_error: true, terminal_reason: "api_error", api_error_status: 429, result: "limit" });
    await tick(3);
    const ev = x.events();
    expect(ev.at(-2)).toEqual({ type: "limit.reached", resetsAt: new Date(1_800_000_000_000).toISOString(), message: expect.stringContaining("额度") });
    expect(ev.at(-1)).toMatchObject({ type: "turn.ended", failure: { kind: "usage_limit" } });
  });

  it("api_retry → retrying", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    x.sim.q.emit({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1242, error_status: 529, error: "overloaded" });
    await tick(2);
    expect(x.events().at(-1)).toEqual({ type: "retrying", attempt: 2, maxRetries: 10, delayMs: 1242, errorStatus: 529 });
  });
});

describe("session.append", () => {
  it("空闲时推一条不发请求的消息（带 client_composed），等它的 result 才回；不发事件、不算一轮", async () => {
    const x = harness();
    await x.open();
    expect((await x.call("session.append", { uuid: "a1", text: "状态板全文" })).result).toBeNull();
    expect(x.sim.q.pushed.at(-1)).toMatchObject({ uuid: "a1", shouldQuery: false, client_composed: true, message: { content: "状态板全文" } });
    expect(x.events()).toEqual([]);
    // 之后的一轮照常，花费的起点不变
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    x.sim.end("u1", 0.2);
    await tick(3);
    expect(x.events().at(-1)).toMatchObject({ type: "turn.ended", status: "completed", costUsd: 0.2 });
  });

  it("有一轮在跑时 → turnActive", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    expect((await x.call("session.append", { uuid: "a1", text: "y" })).error?.code).toBe(RUNNER_ERRORS.turnActive);
  });

  it("追加的那一段 init 也核对", async () => {
    const x = harness();
    await x.open();
    x.sim.silentInit = { tools: [...DOT_TOOLS, "WebFetch"] };
    x.send("session.append", { uuid: "a1", text: "y" });
    await tick(5);
    expect(x.events().at(-1)).toMatchObject({ type: "check.failed", code: "dot_tools_not_locked" });
    expect(x.exits).toEqual([1]);
  });
});

describe("压缩和钩子", () => {
  async function manualCompact(x: H, reseed: string | null): Promise<string> {
    await x.open();
    expect((await x.call("session.compact", { instructions: "按 OpenDots 的格式摘要", reseed })).result).toBeNull();
    await tick(2);
    const pushed = x.sim.q.pushed.at(-1)!;
    expect(pushed.message.content).toBe("/compact 按 OpenDots 的格式摘要");
    expect(pushed.client_composed).toBeUndefined();
    expect(x.events()[0]).toMatchObject({ type: "turn.started", turnId: `compact-${pushed.uuid}` });
    return pushed.uuid;
  }

  it("手动压缩：钩子直接回 reseed；compact_result success 后等到 result 才完成，先 compaction 再 turn.ended", async () => {
    const x = harness();
    const u = await manualCompact(x, "状态板");
    // 压缩中：插话 not_steerable，开新一轮 turnActive
    expect((await x.call("turn.steer", { turnId: `compact-${u}`, text: "z", uuid: "s1" })).result).toBe("not_steerable");
    expect((await x.call("turn.start", { turnId: "t9", text: "z", uuid: "u9" })).error?.code).toBe(RUNNER_ERRORS.turnActive);
    expect(await hook(x, "PreCompact")({ hook_event_name: "PreCompact", trigger: "manual", custom_instructions: "x" }, undefined, { signal: signal() })).toEqual({});
    x.sim.q.emit(lifecycle(u, "started"));
    x.sim.q.emit({ type: "system", subtype: "status", status: "compacting" });
    const out = await hook(x, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() });
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "状态板" } });
    x.sim.q.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 150_000, post_tokens: 9000 } });
    x.sim.q.emit({ type: "system", subtype: "status", status: null, compact_result: "success" });
    await tick(2);
    expect(x.events().some((e) => e.type === "compaction")).toBe(false);
    x.sim.end(u, 0.03, { num_turns: 0, result: "" });
    await tick(3);
    const ev = x.events().filter((e) => e.type !== "item");
    expect(ev.slice(-4)).toEqual([
      expect.objectContaining({ type: "usage.updated", source: "compact_estimate", contextTokens: 9000 }),
      expect.objectContaining({ type: "usage.updated", source: "result" }),
      { type: "compaction", trigger: "manual", ok: true, preTokens: 150_000, postTokensEstimate: 9000, message: null },
      { type: "turn.ended", turnId: `compact-${u}`, status: "completed", failure: null, costUsd: 0.03 },
    ]);
    // 压缩完可以开新一轮
    expect((await x.call("turn.start", { turnId: "t2", text: "z", uuid: "u2" })).result).toBeNull();
  });

  it("补回内容超过 reseedMaxChars → 只回兜底的一句", async () => {
    const x = harness();
    await manualCompact(x, "长".repeat(51));
    const out = await hook(x, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() });
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: RESEED_FALLBACK_TEXT } });
  });

  it("手动压缩没有 reseed → 问核心；compact_result 不是 success → compaction 不成功、turn.ended failed", async () => {
    const x = harness();
    const u = await manualCompact(x, null);
    const p = hook(x, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() });
    await tick(1);
    const req = x.events().find((e) => e.type === "hook.requested")!;
    expect(req).toMatchObject({ hook: "session_start_compact", trigger: "manual" });
    expect((await x.call("hook.respond", { hookRequestId: req.hookRequestId, text: "现渲染的板子" })).result).toBeNull();
    expect(await p).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "现渲染的板子" } });
    // 已经回答过的再回 → requestNotLive
    expect((await x.call("hook.respond", { hookRequestId: req.hookRequestId, text: "x" })).error?.code).toBe(RUNNER_ERRORS.requestNotLive);
    x.sim.q.emit(lifecycle(u, "started"));
    x.sim.q.emit({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "too short" });
    x.sim.end(u, 0, { num_turns: 0, result: "" });
    await tick(3);
    const ev = x.events();
    expect(ev.at(-2)).toMatchObject({ type: "compaction", trigger: "manual", ok: false });
    expect(ev.at(-1)).toMatchObject({ type: "turn.ended", status: "failed", failure: { kind: "other", message: expect.stringContaining("too short") } });
  });

  it("自动压缩：PreCompact 回 preserveInstructions；SessionStart 问核心，10 秒没回答用兜底的一句；边界到了就报 compaction auto", async () => {
    const x = harness();
    await x.open();
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    expect(await hook(x, "PreCompact")({ hook_event_name: "PreCompact", trigger: "auto", custom_instructions: null }, undefined, { signal: signal() })).toEqual({
      systemMessage: "保留在办任务、没回复的问题。",
    });
    x.sim.q.emit({ type: "system", subtype: "status", status: "compacting" });
    await tick(2);
    // 自动压缩进行中：插话 not_steerable
    expect((await x.call("turn.steer", { turnId: "t1", text: "z", uuid: "s1" })).result).toBe("not_steerable");
    const p = hook(x, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() });
    await tick(1);
    expect(x.events().at(-1)).toMatchObject({ type: "hook.requested", trigger: "auto" });
    x.timers.fireAll();
    expect(await p).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: RESEED_FALLBACK_TEXT } });
    x.sim.q.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 170_000, post_tokens: 12_000 } });
    await tick(2);
    expect(x.events().at(-1)).toEqual({ type: "compaction", trigger: "auto", ok: true, preTokens: 170_000, postTokensEstimate: 12_000, message: null });
    // 边界之后插话照常收
    expect((await x.call("turn.steer", { turnId: "t1", text: "z", uuid: "s2" })).result).toBe("steered");
    x.sim.end("u1", 0.4, { user_message_uuids: ["s2"] });
    await tick(3);
    expect(x.events().at(-1)).toMatchObject({ type: "turn.ended", status: "completed" });
  });

  it("钩子等核心时会话关了 → 兜底的一句；SessionStart 不是 compact 来源的不管", async () => {
    const x = harness();
    await x.open();
    expect(await hook(x, "SessionStart")({ hook_event_name: "SessionStart", source: "resume" }, undefined, { signal: signal() })).toEqual({});
    const p = hook(x, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() });
    await x.call("session.close");
    expect(await p).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: RESEED_FALLBACK_TEXT } });
    expect(x.exits).toEqual([]);
  });
});

describe("session.contextUsage", () => {
  it("只用 summary；阈值记下来，之后的用量事件带上", async () => {
    const x = harness();
    await x.open();
    expect((await x.call("session.contextUsage")).result).toEqual({
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      autoCompactThreshold: 167_000,
      isAutoCompactEnabled: true,
      totalTokens: 1200,
    });
    expect(x.sim.q.contextUsageCalls).toEqual([{ detail: "summary" }]);
    await x.call("turn.start", { turnId: "t1", text: "x", uuid: "u1" });
    x.sim.begin("u1");
    x.sim.sample("m1", [{ type: "text", text: "a" }], { input: 5, output: 5 });
    await tick(2);
    expect(x.events().find((e) => e.type === "usage.updated")).toMatchObject({ autoCompactThreshold: 167_000, window: 200_000 });
  });
});

describe("oneshot.run", () => {
  const params = (over: Record<string, unknown> = {}) => ({
    model: "claude-sonnet-5-5",
    effort: null,
    systemPrompt: "你是摘要器。",
    prompt: "把下面的对话摘要：……",
    auth: "api_key",
    configDir: "/data/dots/dot_1/claude/config",
    modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
    cwd: "/data/dots/dot_1/claude/work",
    env: { PATH: "/bin", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" },
    tmpDir: null,
    clientApp: "opendots/0.5.0",
    checkText: "（OpenDots：核对）",
    disallowedTools: ["Bash"],
    ...over,
  });

  /** 提示词推进来时回一段：init（tools 空）、文字、result。 */
  function answer(x: H, opts: { result?: Partial<import("../src/sdk-types.ts").SdkResultMessage>; init?: SdkMessage } = {}): void {
    x.sim.silentInit = { tools: [], mcp: null };
    const q0 = () => x.sim.q;
    x.sdk.onQuery = ((orig) => (q) => {
      orig?.(q);
      const prev = q.onPush;
      q.onPush = (m) => {
        prev?.(m);
        if (m.shouldQuery === false) return;
        q0().emit(opts.init ?? { type: "system", subtype: "init", tools: [], permissionMode: "dontAsk", mcp_servers: [] });
        q0().emit(resultMsg({ result: "摘要正文", total_cost_usd: 0.52, usage: { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...opts.result }));
      };
    })(x.sdk.onQuery);
  }

  it("工具锁定和 Dot 一样，不挂 MCP、不写记录、只跑一次；先核对再推提示词（带 client_composed）", async () => {
    const x = harness();
    await x.init();
    answer(x);
    const r = await x.call("oneshot.run", params());
    expect(r.result).toEqual({ text: "摘要正文", usage: { inputTokens: 900, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.02 });
    const o = x.sim.q.options;
    expect(o.tools).toEqual([]);
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.allowedTools).toEqual([]);
    for (const t of CLAUDE_BUILTIN_TOOLS_2_1_326) expect(o.disallowedTools).toContain(t);
    expect(o.mcpServers).toBeUndefined();
    expect(o.persistSession).toBe(false);
    expect(o.maxTurns).toBe(1);
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.cwd).toBe("/data/dots/dot_1/claude/work");
    expect(o.systemPrompt).toBe("你是摘要器。");
    expect(o.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("5m");
    expect(o.hooks).toBeUndefined();
    expect(x.sim.q.pushed.map((m) => [m.message.content, m.shouldQuery ?? null, m.client_composed ?? null])).toEqual([
      ["（OpenDots：核对）", false, true],
      ["把下面的对话摘要：……", null, true],
    ]);
    expect(x.sim.q.closed).toBe(true);
    expect(x.exits).toEqual([]);
  });

  it("核对时 init 里有工具 → 不推提示词，dot_tools_not_locked，退出", async () => {
    const x = harness();
    await x.init();
    answer(x);
    x.sim.silentInit = { tools: ["Bash"], mcp: null };
    const r = await x.call("oneshot.run", params());
    expect(r.error?.code).toBe(RUNNER_ERRORS.dotToolsNotLocked);
    expect(x.sim.q.pushed).toHaveLength(1);
    expect(x.exits).toEqual([1]);
  });

  it("花费上限 → oneshotFailed，data.kind 是 budget", async () => {
    const x = harness();
    await x.init();
    answer(x, { result: { is_error: true, terminal_reason: "api_error", api_error_status: 402, result: "API Error: 402 opendots_budget_cap: cap" } });
    const r = await x.call("oneshot.run", params());
    expect(r.error).toMatchObject({ code: RUNNER_ERRORS.oneshotFailed, data: { kind: "budget" } });
  });

  it("开了会话的 runner 不能跑 oneshot.run", async () => {
    const x = harness();
    await x.open();
    expect((await x.call("oneshot.run", params())).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
  });
});
