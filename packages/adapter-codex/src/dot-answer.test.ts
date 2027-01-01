// SPDX-License-Identifier: GPL-3.0-or-later
// Offline protocol fakes only: no executable, account files, network or model.
import { describe, expect, it } from "vitest";
import type { DotBrainAnswerInput, DotToolCheck, ManagedChild, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { createCodexDotDriver, type CodexDotDriverDeps } from "./dot-driver.ts";
import { dotConfigFingerprint } from "./dot-config.ts";

type Frame = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
type Handler = (params: Record<string, unknown>, push: (frame: unknown) => void) => unknown;
const CONFIG = { model: "gpt-test", model_provider: "openai", mcp_servers: { external: { url: "https://example.invalid/mcp" } }, features: {} };
const INPUT = { dotId: "dot_1", sessionId: "unused_session", model: null, effort: null, readOnlyFallback: true, dirs: { cwd: "/empty/answer", stateDir: "/unused/state", tmpDir: "/empty/tmp" } };
const THREAD = (isolated = true) => ({
  thread: { id: "ephemeral_thread", ephemeral: true, path: null, parentThreadId: null, forkedFromId: null },
  isolatedDynamicTools: isolated, modelProvider: "openai", sandbox: { type: "readOnly", networkAccess: false },
  activePermissionProfile: { id: "opendots_dot" }, approvalPolicy: "untrusted", approvalsReviewer: "user",
});
const DISABLED = { name: "external", runtimeStatus: "disabled", tools: {}, resources: [], resourceTemplates: [] };
const ITEM = (item: unknown) => ({ method: "item/completed", params: { threadId: "ephemeral_thread", turnId: "turn_answer", item } });
const COMPLETE = { method: "turn/completed", params: { threadId: "ephemeral_thread", turn: { id: "turn_answer", status: "completed", error: null } } };
const TEXT = ITEM({ id: "answer", type: "agentMessage", text: "答案" });

function setup(over: Partial<CodexDotDriverDeps> = {}, handlers: Record<string, Handler> = {}) {
  const sent: Frame[] = [];
  const spawned: SpawnSpec[] = [];
  const terminated: string[] = [];
  const checks: unknown[] = [];
  let stdout: (chunk: string) => void = () => {};
  let exited!: (info: { code: number | null; signal: string | null }) => void;
  const push = (frame: unknown) => stdout(JSON.stringify(frame) + "\n");
  const methods = {
    initialize: () => ({ userAgent: "codex/0.180.0-alpha.5.1" }),
    "config/read": () => ({ config: CONFIG, origins: {} }),
    "thread/start": () => THREAD(),
    "mcpServerStatus/list": () => ({ data: [DISABLED], nextCursor: null }),
    "account/read": () => ({ account: { type: "chatgpt" } }),
    "thread/unsubscribe": () => ({}),
    "turn/interrupt": () => ({}),
    "turn/start": (_p: Record<string, unknown>, later: (frame: unknown) => void) => {
      later(TEXT);
      later(COMPLETE);
      return { turn: { id: "turn_answer" } };
    },
    ...handlers,
  } as Record<string, Handler>;
  const child: ManagedChild = {
    processId: "answer_process", pid: 12345,
    write: (chunk) => {
      for (const line of chunk.split("\n").filter(Boolean)) {
        const frame = JSON.parse(line) as Frame;
        sent.push(frame);
        if (!frame.method || frame.id === undefined) continue;
        const handler = methods[frame.method];
        if (!handler) throw new Error(`Unexpected request ${frame.method}`);
        const later = (notification: unknown) => setImmediate(() => setImmediate(() => push(notification)));
        const result = handler(frame.params ?? {}, later);
        setImmediate(() => push({ id: frame.id, result }));
      }
    },
    closeStdin: () => {}, onStdout: (listener) => { stdout = listener; }, onStderr: () => {},
    exited: new Promise((resolve) => { exited = resolve; }),
  };
  const pm: ProcessManager = {
    spawn: async (spec) => { spawned.push(spec); return child; },
    terminate: async (id) => { terminated.push(id); exited({ code: null, signal: "SIGTERM" }); },
  };
  const baseCheck: DotToolCheck = {
    version: "0.180.0-alpha.5.1", model: "gpt-test", configFingerprint: dotConfigFingerprint(CONFIG), ok: true,
    visibleTools: ["mcp__opendots_dot/capabilities", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"],
    message: null, checkedAt: "2026-12-31T00:00:00Z",
  };
  const driver = createCodexDotDriver({
    processManager: pm, codexBinary: "/fake/codex", codexHome: "/fake/home", platform: "linux", windowsSandbox: null,
    baseEnv: { PATH: "/bin" }, version: baseCheck.version, defaultModel: null, autoCompactFraction: 0.9, toolTimeoutSec: 30,
    modelCatalog: async () => "/fake/catalog.json", summaryTimeoutMs: 1_000, accountReadTimeoutMs: 10,
    ensureToolCheck: async (request) => { checks.push(request); return { ...baseCheck, version: request.version, model: request.model }; },
    ...over,
  });
  let authorizations = 0;
  const usage: Parameters<DotBrainAnswerInput["onUsage"]>[0][] = [];
  const ask: DotBrainAnswerInput = {
    systemPrompt: "只回答本条问题", prompt: "本条问题", model: null, effort: null,
    beforeSend: () => { authorizations++; }, onUsage: (snapshot) => { usage.push(snapshot); },
  };
  return { driver, child, pm, ask, sent, spawned, terminated, checks, push, usage,
    authorizations: () => authorizations, request: (method: string) => sent.find((frame) => frame.method === method)! };
}

describe("Codex detached text answers", () => {
  it.each(["linux", "win32"])("%s: verifies .180 isolation, sends one fresh question and terminates", async (platform) => {
    const t = setup({ platform, windowsSandbox: platform === "win32" ? "mxc" : null });
    expect(await t.driver.answer!(INPUT, t.ask)).toBe("答案");
    expect(t.authorizations()).toBe(1);
    expect(t.terminated).toEqual(["answer_process"]);
    expect(t.spawned[0]).toMatchObject({ cwd: INPUT.dirs.cwd, owner: { kind: "dot", id: INPUT.dotId }, env: { TMPDIR: INPUT.dirs.tmpDir, TMP: INPUT.dirs.tmpDir, TEMP: INPUT.dirs.tmpDir } });
    expect(t.spawned[0]!.args).toContain("plugins");
    expect(t.spawned[0]!.args).toContain("apps");
    expect(t.request("initialize").params).toMatchObject({ capabilities: { experimentalApi: true } });
    expect(t.request("thread/start").params).toMatchObject({
      ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], environments: [], developerInstructions: t.ask.systemPrompt,
      config: { mcp_servers: { external: { enabled: false } }, features: { apps: false, plugins: false, hooks: false, shell_snapshot: false }, history: { persistence: "none" } },
    });
    expect(t.request("thread/start").params).not.toHaveProperty("threadId");
    expect(t.request("thread/start").params).not.toHaveProperty("config.mcp_servers.opendots_dot");
    expect(t.request("turn/start").params).toEqual({ threadId: "ephemeral_thread", input: [{ type: "text", text: t.ask.prompt, text_elements: [] }] });
    expect(t.sent.filter((f) => f.method === "turn/start")).toHaveLength(1);
    expect(t.sent.some((f) => /resume|fork|turns\/list|thread\/read|sample/.test(f.method ?? ""))).toBe(false);
    // A successful ordinary Dot probe contains MCP helpers: it must remain usable.
    expect(t.checks).toHaveLength(1);
  });

  it.each(["0.169.0", "0.171.0-alpha.13", "0.172.0-alpha.2"])("%s: does not require newer experimental policy fields", async (version) => {
    const t = setup({ version }, { "thread/start": () => { const { isolatedDynamicTools: _, ...thread } = THREAD(); return thread; } });
    expect(await t.driver.answer!(INPUT, t.ask)).toBe("答案");
    expect(t.request("initialize").params).toMatchObject({ capabilities: { experimentalApi: false } });
    expect(t.request("thread/start").params).not.toHaveProperty("isolatedDynamicTools");
    expect(t.request("thread/start").params).toHaveProperty("config.model_catalog_json", "/fake/catalog.json");
  });

  it("probes the effective answer model, never the Dot model that it overrides", async () => {
    const t = setup();
    await t.driver.answer!({ ...INPUT, model: "dot-model" }, { ...t.ask, model: "answer-model", effort: "high" });
    expect(t.checks).toEqual([{ version: "0.180.0-alpha.5.1", model: "answer-model", fingerprint: dotConfigFingerprint(CONFIG), force: false }]);
    expect(t.request("thread/start").params).toMatchObject({ model: "answer-model", config: { model_reasoning_effort: "high" } });
  });

  it.each([
    { label: "isolation not acknowledged", thread: { ...THREAD(), isolatedDynamicTools: false } },
    { label: "persistent thread", thread: { ...THREAD(), thread: { ...THREAD().thread, ephemeral: false } } },
    { label: "inherited history", thread: { ...THREAD(), thread: { ...THREAD().thread, parentThreadId: "old" } } },
    { label: "wrong sandbox", thread: { ...THREAD(), sandbox: { type: "dangerFullAccess" } } },
  ])("fails before authorization or question: $label", async ({ thread }) => {
    const t = setup({}, { "thread/start": () => thread });
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toThrow();
    expect(t.authorizations()).toBe(0);
    expect(t.sent.some((f) => f.method === "turn/start")).toBe(false);
    expect(t.terminated).toEqual(["answer_process"]);
  });

  it.each([
    { ...DISABLED, runtimeStatus: "connected" },
    { ...DISABLED, tools: { unexpected: {} } },
    { ...DISABLED, resources: [{}] },
    { ...DISABLED, resourceTemplates: [{}] },
  ])("refuses disabled-but-exposed or active MCP before sending", async (server) => {
    const t = setup({}, { "mcpServerStatus/list": () => ({ data: [server], nextCursor: null }) });
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toThrow("没有完全关闭");
    expect(t.authorizations()).toBe(0);
    expect(t.sent.some((f) => f.method === "turn/start")).toBe(false);
  });

  it("does not use the acknowledged read-only fallback when tool verification fails", async () => {
    const t = setup({ ensureToolCheck: async () => ({ version: "0.180.0-alpha.5.1", model: "gpt-test", configFingerprint: dotConfigFingerprint(CONFIG), ok: false, visibleTools: ["exec"], message: "extra tools", failure: "extra_tools", extraTools: ["exec"], checkedAt: "now" }) });
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toThrow("工具核对未通过");
    expect(t.sent.some((f) => f.method === "thread/start")).toBe(false);
    expect(t.authorizations()).toBe(0);
  });

  it("runs authorization exactly once after validation; a thrown authorization sends nothing", async () => {
    const t = setup();
    let count = 0;
    const refusal = new Error("permission changed");
    await expect(t.driver.answer!(INPUT, { ...t.ask, beforeSend: () => { count++; throw refusal; } })).rejects.toBe(refusal);
    expect(count).toBe(1);
    expect(t.sent.some((f) => f.method === "account/read")).toBe(true);
    expect(t.sent.some((f) => f.method === "turn/start")).toBe(false);
    expect(t.terminated).toEqual(["answer_process"]);
  });

  it.each(["commandExecution", "mcpToolCall", "dynamicToolCall", "functionCallOutput", "contextCompaction", "hookPrompt", "unknownFutureTool"])("rejects %s immediately even if answer text follows", async (type) => {
    const t = setup({}, { "turn/start": (_p, later) => { later(ITEM({ id: "tool", type })); later(TEXT); later(COMPLETE); return { turn: { id: "turn_answer" } }; } });
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toThrow("拒绝了工具或额外上下文");
    expect(t.terminated).toEqual(["answer_process"]);
  });

  it("declines unscoped server tool requests and stops without waiting for completion", async () => {
    const t = setup({}, { "turn/start": (_p, later) => { later({ id: "server_request", method: "item/tool/call", params: { name: "write" } }); return { turn: { id: "turn_answer" } }; } });
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toThrow("item/tool/call");
    expect(t.sent.find((f) => f.id === "server_request")).toMatchObject({ error: { code: -32601 } });
    expect(t.terminated).toEqual(["answer_process"]);
  });

  it("does not accept out-of-order text from a different turn before turn/start responds", async () => {
    let pushBeforeResponse: (frame: unknown) => void = () => {};
    const t = setup({}, { "turn/start": () => {
      pushBeforeResponse({ method: "item/completed", params: { threadId: "ephemeral_thread", turnId: "wrong_turn", item: { type: "agentMessage", id: "wrong", text: "unrelated text" } } });
      return { turn: { id: "turn_answer" } };
    } });
    pushBeforeResponse = t.push;
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toThrow("轮次编号不一致");
    expect(t.terminated).toEqual(["answer_process"]);
  });

  it("accepts verified fast mode with its exact fingerprint and empty tool policy", async () => {
    const config = { ...CONFIG, features: { fast_mode: true, memories: true, wake_on_agent_messages: true } };
    const fingerprint = dotConfigFingerprint(config);
    const t = setup({ ensureToolCheck: async (req) => {
      expect(req.fingerprint).toBe(fingerprint);
      return { ok: true, version: req.version, model: req.model, configFingerprint: fingerprint, checkedAt: "now", visibleTools: [], message: null };
    } }, {
      "config/read": () => ({ config, origins: { "features.fast_mode": {}, "features.memories": {}, "features.wake_on_agent_messages": {} } }),
      "mcpServerStatus/list": () => ({ data: [], nextCursor: null }),
    });
    await expect(t.driver.answer!(INPUT, t.ask)).resolves.toBe("答案");
    expect(t.request("thread/start").params).toMatchObject({ isolatedDynamicTools: true, dynamicTools: [], ephemeral: true });
    expect(t.authorizations()).toBe(1);
  });

  it.each(["features", "thread", "sandbox", "cleanup"])("preserves the %s failure even if cleanup also fails", async stage => {
    const t = setup({}, {
      "config/read": () => stage === "features" ? { config: { ...CONFIG, features: { unknown_tool: true } }, origins: { "features.unknown_tool": {} } } : { config: CONFIG, origins: {} },
      "thread/start": () => stage === "sandbox" ? { ...THREAD(), sandbox: { type: "dangerFullAccess" } } : THREAD(stage !== "thread"),
    });
    t.pm.terminate = async () => { throw new Error("synthetic cleanup failure"); };
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toMatchObject({ answerStage: stage });
    expect(t.authorizations()).toBe(stage === "cleanup" ? 1 : 0);
  });

  it("reports cumulative reliable usage snapshots and known auth source", async () => {
    const usage = (inputTokens: number, outputTokens: number) => ({ method: "thread/tokenUsage/updated", params: { threadId: "ephemeral_thread", turnId: "turn_answer", tokenUsage: { last: { inputTokens: 100, outputTokens: 10 }, total: { inputTokens, outputTokens, cachedInputTokens: 20, cacheWriteInputTokens: 0 } } } });
    const t = setup({}, { "turn/start": (_p, later) => {
      later(TEXT); later(usage(100, 10)); later(usage(100, 10)); later(COMPLETE);
      return { turn: { id: "turn_answer" } };
    } });
    await t.driver.answer!(INPUT, t.ask);
    expect(t.usage).toEqual([1, 2].map(() => ({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: null, costSource: "unmetered" })));
  });

  it("cancels before start, inside authorization, or while the answer is pending", async () => {
    const pre = new AbortController(); pre.abort();
    const early = setup();
    await expect(early.driver.answer!(INPUT, { ...early.ask, signal: pre.signal })).rejects.toThrow("取消");
    expect(early.spawned).toEqual([]);
    const last = new AbortController();
    const authorized = setup();
    await expect(authorized.driver.answer!(INPUT, { ...authorized.ask, signal: last.signal, beforeSend: () => last.abort() })).rejects.toThrow("取消");
    expect(authorized.sent.some((f) => f.method === "turn/start")).toBe(false);
    let started!: () => void;
    const start = new Promise<void>((resolve) => { started = resolve; });
    const ac = new AbortController();
    const running = setup({}, { "turn/start": () => { started(); return { turn: { id: "turn_answer" } }; } });
    const answer = running.driver.answer!(INPUT, { ...running.ask, signal: ac.signal });
    await start; ac.abort();
    await expect(answer).rejects.toThrow("取消");
    expect(running.terminated).toEqual(["answer_process"]);
  });

  it("cancels a pending probe without spawning or sending after it eventually resolves", async () => {
    let release!: () => void;
    const probe = new Promise<void>((resolve) => { release = resolve; });
    const t = setup({ waitForProbe: () => probe });
    const ac = new AbortController();
    const answer = t.driver.answer!(INPUT, { ...t.ask, signal: ac.signal });
    ac.abort();
    await expect(answer).rejects.toThrow("取消");
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(t.spawned).toEqual([]);
    expect(t.authorizations()).toBe(0);
  });

  it.each([
    { account: { type: "apiKey" }, expected: "token_estimate" },
    { account: null, expected: "unknown_auth" },
  ])("does not label unknown or API-key authentication as subscription: $expected", async ({ account, expected }) => {
    const t = setup({}, {
      "account/read": () => ({ account }),
      "turn/start": (_p, later) => {
        later(TEXT);
        later({ method: "thread/tokenUsage/updated", params: { threadId: "ephemeral_thread", turnId: "turn_answer", tokenUsage: { last: { inputTokens: 10 }, total: { inputTokens: 10, outputTokens: 1 } } } });
        later(COMPLETE);
        return { turn: { id: "turn_answer" } };
      },
    });
    await t.driver.answer!(INPUT, t.ask);
    expect(t.usage[0]).toMatchObject({ inputTokens: 10, outputTokens: 1, costSource: expected, costUsd: null });
  });

  it("allows reasoning-only continuation when the empty dynamic tool policy was acknowledged", async () => {
    const t = setup({}, { "turn/start": (_p, later) => {
      later(ITEM({ id: "thought", type: "reasoning" }));
      later({ method: "thread/tokenUsage/updated", params: { threadId: "ephemeral_thread", turnId: "turn_answer",
        tokenUsage: { last: { inputTokens: 10 }, total: { inputTokens: 10, outputTokens: 3 } } } });
      later(TEXT); later(COMPLETE);
      return { turn: { id: "turn_answer" } };
    } });
    await expect(t.driver.answer!(INPUT, t.ask)).resolves.toBe("答案");
  });

  it("on older versions refuses an unreported tool inferred from two distinct sampling boundaries", async () => {
    const t = setup({ version: "0.169.0" }, { "turn/start": (_p, later) => {
      for (const inputTokens of [10, 20]) later({ method: "thread/tokenUsage/updated", params: { threadId: "ephemeral_thread", turnId: "turn_answer", tokenUsage: { last: { inputTokens: 10 }, total: { inputTokens, outputTokens: 1 } } } });
      later(TEXT); later(COMPLETE);
      return { turn: { id: "turn_answer" } };
    } });
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toThrow("unseen_tool");
    expect(t.terminated).toEqual(["answer_process"]);
  });

  it.each(["before", "after"])("terminates a child when cancellation falls %s spawn resolution", async (when) => {
    let resolveSpawn!: (child: ManagedChild) => void;
    let spawnStarted!: () => void;
    const spawning = new Promise<void>((resolve) => { spawnStarted = resolve; });
    const t = setup();
    const ac = new AbortController();
    const driver = createCodexDotDriver({
      processManager: { ...t.pm, spawn: () => { spawnStarted(); return new Promise((resolve) => { resolveSpawn = resolve; }); } },
      codexBinary: "/fake/codex", codexHome: "/fake/home", platform: "linux", windowsSandbox: null, baseEnv: {},
      version: "0.180.0-alpha.5.1", defaultModel: null, autoCompactFraction: 0.9, toolTimeoutSec: 30,
      modelCatalog: async () => "unused", ensureToolCheck: async () => { throw new Error("must not probe"); },
    });
    const answer = driver.answer!(INPUT, { ...t.ask, signal: ac.signal });
    await spawning;
    if (when === "before") {
      ac.abort();
      await expect(answer).rejects.toThrow("取消");
      resolveSpawn(t.child);
    } else {
      resolveSpawn(t.child);
      queueMicrotask(() => ac.abort());
      await expect(answer).rejects.toThrow("取消");
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(t.terminated).toEqual(["answer_process"]);
    expect(t.sent).toEqual([]);
  });

  it("times out the whole detached operation and releases the process", async () => {
    const t = setup({ summaryTimeoutMs: 15 }, { "turn/start": () => ({ turn: { id: "turn_answer" } }) });
    await expect(t.driver.answer!(INPUT, t.ask)).rejects.toThrow("超时");
    expect(t.terminated).toEqual(["answer_process"]);
  });
});
