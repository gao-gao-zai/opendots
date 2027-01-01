// SPDX-License-Identifier: MIT
// runner 的 JSON-RPC（m4-spec 5.4）：直接喂行，看写出去的行。SDK 用假的，不起 CLI。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNNER_ERRORS, RUNNER_PROTOCOL_VERSION } from "../src/protocol.ts";
import { resultOutcome } from "../src/map.ts";
import { PROBE_API_KEY, PROBE_BASE_URL, Runner } from "../src/runner.ts";
import type { SdkModule } from "../src/sdk-types.ts";
import { FakeSdk, fakeAutoInit, tick } from "./helpers.ts";
import { openParams } from "./replay.ts";

interface Frame {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

let dir: string;
let sdkPath: string;
let bundled: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-runner-test-"));
  const pkg = path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.326" }));
  sdkPath = path.join(pkg, "sdk.mjs");
  fs.writeFileSync(sdkPath, "export {};\n");
  const native = path.join(dir, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`);
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, "package.json"), JSON.stringify({ name: `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`, version: "0.3.326" }));
  bundled = path.join(native, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(bundled, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function harness(
  over: { loadSdk?: (p: string) => Promise<SdkModule>; sdkPathArg?: string | null; env?: Record<string, string | undefined>; platform?: string; cliVersion?: string | null } = {},
) {
  const frames: Frame[] = [];
  const exits: number[] = [];
  const sdk = new FakeSdk();
  const loaded: string[] = [];
  const cliCalls: string[] = [];
  const runner = new Runner({
    write: (line) => frames.push(JSON.parse(line) as Frame),
    exit: (c) => exits.push(c),
    env: over.env ?? { PATH: "/nonexistent-bin", ANTHROPIC_API_KEY: "sk-runner-own-env" },
    ...(over.platform ? { platform: over.platform } : {}),
    isRoot: false,
    sdkPathArg: over.sdkPathArg === undefined ? sdkPath : over.sdkPathArg,
    loadSdk:
      over.loadSdk ??
      (async (p) => {
        loaded.push(p);
        return sdk;
      }),
    cliVersion: async (exe) => {
      cliCalls.push(exe);
      return over.cliVersion === undefined ? "2.1.326" : over.cliVersion;
    },
    realpath: (p) => p,
    stderr: () => {},
  });
  let nextId = 1;
  const call = async (method: string, params: unknown = {}): Promise<Frame> => {
    const id = nextId++;
    runner.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    for (let i = 0; i < 50; i++) {
      const f = frames.find((x) => x.id === id);
      if (f) return f;
      await tick(1);
    }
    throw new Error(`${method} 没有回复`);
  };
  const init = () => call("initialize", { protocolVersion: RUNNER_PROTOCOL_VERSION, sdkPath, executable: null });
  return { runner, frames, exits, sdk, loaded, cliCalls, call, init };
}

describe("initialize", () => {
  it("成功初始化后拒绝再次 initialize，不替换 SDK 或版本", async () => {
    const h = harness();
    await h.init();
    fs.writeFileSync(path.join(path.dirname(sdkPath), "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.325" }));
    expect((await h.init()).error).toMatchObject({ code: RUNNER_ERRORS.invalidRequest, message: expect.stringContaining("不能再次 initialize") });
    expect(h.loaded).toEqual([sdkPath]);
    expect(h.cliCalls).toHaveLength(1);
    expect((await h.call("session.open", openParams())).error).toBeUndefined();
    expect(h.sdk.queries).toHaveLength(1);
    await h.call("session.close");
  });

  it("初始化等待期间拒绝并发 initialize 和 session.open，完成后才发布就绪状态", async () => {
    const sdk = new FakeSdk();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ loadSdk: async () => { await gate; return sdk; } });
    const first = h.init();
    try {
      await tick(2);
      expect((await h.init()).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
      expect((await h.call("session.open", openParams({ nativeAutoReview: true, network: true }))).error?.code).toBe(RUNNER_ERRORS.notReady);
      expect(sdk.queries).toHaveLength(0);
      expect(h.cliCalls).toHaveLength(0);
    } finally { release(); }
    expect((await first).error).toBeUndefined();
    expect((await h.call("session.open", openParams())).error).toBeUndefined();
    expect(sdk.queries).toHaveLength(1);
    await h.call("session.close");
  });

  it("读 SDK 版本，找 SDK 自带的 claude，问它的版本", async () => {
    const h = harness();
    const r = await h.init();
    expect(r.result).toEqual({ protocolVersion: RUNNER_PROTOCOL_VERSION, features: ["dot", "remote", "detached_answer"], runnerVersion: "0.1.0", sdkVersion: "0.3.326", cliVersion: "2.1.326" });
    expect(h.loaded).toEqual([sdkPath]);
    expect(h.cliCalls).toEqual([fs.realpathSync(bundled)]);
  });

  it("Windows：PATH 叫 Path 也找得到 claude.exe（SDK 自带的没装上时，WIN-06）", async () => {
    if (process.platform === "win32") fs.rmSync(bundled);
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude.cmd"), "@echo off\r\n", { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "claude.exe"), "", { mode: 0o755 });
    // 平台按 win32 算：SDK 自带的找的是 claude-agent-sdk-win32-<架构>/claude.exe，这里没装
    const h = harness({ env: { Path: `${path.join(dir, "nothing")};${bin}` }, platform: "win32" });
    const r = await h.init();
    expect(r.error).toBeUndefined();
    expect(h.cliCalls).toEqual([path.join(bin, "claude.exe")]);
  });

  it("Windows：PATH 里只有 npm 装的 claude.cmd，initialize 明确报错，之后的方法一律 notReady（WIN-06）", async () => {
    if (process.platform === "win32") fs.rmSync(bundled);
    const bin = path.join(dir, "npm");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude.cmd"), "@echo off\r\n", { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const h = harness({ env: { Path: bin }, platform: "win32" });
    const r = await h.init();
    expect(r.error?.code).toBe(RUNNER_ERRORS.internal);
    expect(r.error?.message).toContain(path.join(bin, "claude.cmd"));
    expect(r.error?.message).toContain("claude.exe 的路径");
    expect(h.cliCalls).toEqual([]);
    expect((await h.call("probe", { configDir: null, auth: "api_key", env: {} })).error?.code).toBe(RUNNER_ERRORS.notReady);
    // 条目填了 claude.exe 的路径就照常
    const h2 = harness({ env: { Path: bin }, platform: "win32" });
    expect((await h2.call("initialize", { protocolVersion: RUNNER_PROTOCOL_VERSION, sdkPath, executable: "C:\\tools\\claude.exe" })).error).toBeUndefined();
    expect(h2.cliCalls).toEqual(["C:\\tools\\claude.exe"]);
  });

  it("别的系统：PATH 只认大写，claude.cmd 不当回事；什么都没找到时照旧回 cliVersion null", async () => {
    const bin = path.join(dir, "npm");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude.cmd"), "", { mode: 0o755 });
    fs.rmSync(bundled);
    const h = harness({ env: { Path: bin, PATH: "/nonexistent-bin" }, platform: "linux" });
    const r = await h.init();
    expect(r.result).toMatchObject({ cliVersion: null, sdkVersion: "0.3.326" });
    expect(h.cliCalls).toEqual([]);
  });

  it("条目指定了 claude 时用它", async () => {
    const h = harness();
    await h.call("initialize", { protocolVersion: RUNNER_PROTOCOL_VERSION, sdkPath, executable: "/opt/my/claude" });
    expect(h.cliCalls).toEqual(["/opt/my/claude"]);
  });

  it("协议版本不一致：回自己的版本，不加载 SDK，之后的方法一律 notReady", async () => {
    const h = harness();
    const r = await h.call("initialize", { protocolVersion: 99, sdkPath, executable: null });
    expect(r.result).toMatchObject({ protocolVersion: RUNNER_PROTOCOL_VERSION, sdkVersion: null });
    expect(h.loaded).toEqual([]);
    expect((await h.call("probe", { configDir: null, auth: "api_key", env: {} })).error?.code).toBe(RUNNER_ERRORS.notReady);
    expect((await h.call("session.open", openParams())).error?.code).toBe(RUNNER_ERRORS.notReady);
  });

  it("找不到 SDK → sdkNotFound；加载失败 → sdkLoadFailed", async () => {
    const h = harness({ sdkPathArg: null });
    const r = await h.call("initialize", { protocolVersion: RUNNER_PROTOCOL_VERSION, sdkPath: path.join(dir, "nope.mjs"), executable: null });
    expect(r.error?.code).toBe(RUNNER_ERRORS.sdkNotFound);
    const h2 = harness({ loadSdk: async () => Promise.reject(new Error("坏了")) });
    const r2 = await h2.init();
    expect(r2.error).toEqual({ code: RUNNER_ERRORS.sdkLoadFailed, message: "加载 Claude Agent SDK 失败：坏了" });
  });

  it("initialize 没给 sdkPath 时用命令行的 --sdk", async () => {
    const h = harness();
    const r = await h.call("initialize", { protocolVersion: RUNNER_PROTOCOL_VERSION, sdkPath: "", executable: null });
    expect(r.result).toMatchObject({ sdkVersion: "0.3.326" });
  });
});

describe("帧", () => {
  it("解析不了 → parseError；没有方法 → methodNotFound；不是请求 → invalidRequest", async () => {
    const h = harness();
    h.runner.handleLine("{not json");
    h.runner.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 5 }));
    h.runner.handleLine("   ");
    expect(h.frames).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: RUNNER_ERRORS.parseError, message: "无法解析的行" } },
      { jsonrpc: "2.0", id: null, error: { code: RUNNER_ERRORS.invalidRequest, message: "不是 JSON-RPC 请求" } },
    ]);
    expect((await h.call("nope")).error?.code).toBe(RUNNER_ERRORS.methodNotFound);
  });

  it("会话没打开时 turn.start 等 → notReady", async () => {
    const h = harness();
    await h.init();
    expect((await h.call("turn.start", { turnId: "t", text: "x", uuid: "u" })).error?.code).toBe(RUNNER_ERRORS.notReady);
    expect((await h.call("request.respond", { requestId: "r", response: { kind: "decision", optionId: "allow" } })).error?.code).toBe(RUNNER_ERRORS.notReady);
  });
});

describe("原生 auto 版本准入", () => {
  it.each([
    { sdk: null, cli: "2.1.326" },
    { sdk: "unknown", cli: "2.1.326" },
    { sdk: "0.3.325", cli: "2.1.326" },
    { sdk: "0.4.0", cli: "2.1.326" },
    { sdk: "0.3.326", cli: null },
    { sdk: "0.3.326", cli: "2.1.325" },
    { sdk: "0.3.326", cli: "3.0.0" },
    { sdk: "0.3.327-rc.1", cli: "2.1.327" },
  ])("SDK $sdk / CLI $cli 不在兼容范围时，在创建 query 前拒绝 auto，普通会话仍可用", async ({ sdk, cli }) => {
    fs.writeFileSync(path.join(path.dirname(sdkPath), "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", ...(sdk === null ? {} : { version: sdk }) }));
    const h = harness({ cliVersion: cli });
    await h.init();
    const open = await h.call("session.open", openParams({ nativeAutoReview: true, network: true }));
    expect(open.error).toMatchObject({ code: RUNNER_ERRORS.openFailed, message: expect.stringContaining("兼容范围") });
    expect(h.sdk.queries).toHaveLength(0);
    expect((await h.call("session.open", openParams())).error).toBeUndefined();
    await h.call("session.close");
  });

  it.each([
    { sdk: "0.3.326", cli: "2.1.326" },
    { sdk: "0.3.327", cli: "2.1.327" },
    { sdk: "0.3.999", cli: "2.2.0" },
    { sdk: "0.3.327+vendor.1", cli: "2.99.0+build.7" },
  ])("兼容范围内 SDK $sdk / CLI $cli 仍须通过当前会话的无模型能力核对", async ({ sdk, cli }) => {
    fs.writeFileSync(path.join(path.dirname(sdkPath), "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: sdk }));
    const h = harness({ cliVersion: cli });
    await h.init();
    h.sdk.onQuery = (query) => { query.initResponse = { claude_code_version: cli }; query.onPush = (message) => {
      if (message.shouldQuery !== false) return;
      query.emit(fakeAutoInit(query));
      query.emit({ type: "result", subtype: "success", is_error: false, num_turns: 0, user_message_uuids: [message.uuid] });
    }; };
    expect((await h.call("session.open", openParams({ nativeAutoReview: true, network: true }))).error).toBeUndefined();
    expect(h.sdk.queries).toHaveLength(1);
    expect(h.sdk.last.options.hooks!.PreToolUse![0]!.onFailure).toBe("block");
    await h.call("session.close");
  });
});

describe("probe", () => {
  it("API 密钥：假密钥加不可达地址，不推消息，读模型和认证，关掉 query，删掉临时目录", async () => {
    const h = harness();
    await h.init();
    const r = await h.call("probe", { configDir: null, auth: "api_key", env: { PATH: "/bin", HOME: "/home/u", ANTHROPIC_API_KEY: "sk-should-drop" } });
    expect(r.result).toEqual({
      models: [
        { id: "default", displayName: "Default", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "sonnet", displayName: "Sonnet", efforts: ["low", "medium", "high"] },
      ],
      apiKeySource: "ANTHROPIC_API_KEY",
      tokenSource: "none",
      authenticated: true,
      message: null,
    });
    const q = h.sdk.last;
    expect(q.options.env.ANTHROPIC_API_KEY).toBe(PROBE_API_KEY);
    expect(q.options.env.ANTHROPIC_BASE_URL).toBe(PROBE_BASE_URL);
    expect(Object.values(q.options.env)).not.toContain("sk-should-drop");
    expect(Object.values(q.options.env)).not.toContain("sk-runner-own-env");
    expect(q.options.settingSources).toEqual([]);
    expect(q.options.mcpServers).toEqual({});
    expect(q.options.pathToClaudeCodeExecutable).toBe(fs.realpathSync(bundled));
    await tick(3);
    expect(q.pushed).toEqual([]);
    expect(q.closed).toBe(true);
    expect(fs.existsSync(q.options.cwd)).toBe(false);
    expect(fs.existsSync(q.options.env.CLAUDE_CONFIG_DIR!)).toBe(false);
  });

  it("订阅登录：用条目的配置目录，不设 ANTHROPIC_*；没有登录凭据时 authenticated=false 并提示 /login", async () => {
    const h = harness();
    await h.init();
    h.sdk.onQuery = (q) => {
      q.account = { tokenSource: "none", apiKeySource: "none" };
    };
    const cfg = path.join(dir, "cfg");
    fs.mkdirSync(cfg);
    const r = await h.call("probe", { configDir: cfg, auth: "subscription", env: { PATH: "/bin", ANTHROPIC_BASE_URL: "http://x" } });
    expect(r.result).toMatchObject({ authenticated: false, tokenSource: "none" });
    expect((r.result as { message: string }).message).toContain(`CLAUDE_CONFIG_DIR=${cfg} claude`);
    const q = h.sdk.last;
    expect(Object.keys(q.options.env).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([]);
    expect(q.options.env.CLAUDE_CONFIG_DIR).toBe(cfg);
    expect(q.options.settings).toEqual({ autoMemoryEnabled: false });
    // 条目的配置目录不能删。
    expect(fs.existsSync(cfg)).toBe(true);

    h.sdk.onQuery = (q2) => {
      q2.account = { tokenSource: "claude.ai", subscriptionType: "max" };
    };
    expect((await h.call("probe", { configDir: cfg, auth: "subscription", env: {} })).result).toMatchObject({ authenticated: true, message: null });
  });

  it("API 密钥没用上 → authenticated=false；CLI 起不来 → 出错", async () => {
    const h = harness();
    await h.init();
    h.sdk.onQuery = (q) => {
      q.account = { apiKeySource: "none" };
    };
    expect((await h.call("probe", { configDir: null, auth: "api_key", env: {} })).result).toMatchObject({ authenticated: false });
    h.sdk.onQuery = (q) => {
      q.initError = new Error("CLI 退出了");
    };
    const r = await h.call("probe", { configDir: null, auth: "api_key", env: {} });
    expect(r.error).toEqual({ code: RUNNER_ERRORS.internal, message: "检测 Claude 失败：CLI 退出了" });
  });
});

describe("服务器上的（remote，m7-spec 8.2）", () => {
  const remote = { inheritEnv: { names: ["HTTPS_PROXY"], prefixes: ["ANTHROPIC_", "CLAUDE_CODE_"] }, readUserSettings: true };
  // runner 自己的环境是助手从服务器的登录环境填的
  const serverEnv = {
    PATH: "/nonexistent-bin",
    ANTHROPIC_API_KEY: "sk-server",
    ANTHROPIC_BASE_URL: "https://gw.example",
    CLAUDE_CODE_USE_BEDROCK: "0",
    HTTPS_PROXY: "http://p:1",
    CLAUDE_CONFIG_DIR: "/should-not-inherit",
    OTHER_SECRET: "x",
  };

  it("probe：不填假密钥，按名字和前缀挑 runner 自己的环境；configDir 为 null 不设 CLAUDE_CONFIG_DIR；读用户设置；按账号信息判断登录", async () => {
    const h = harness({ env: serverEnv });
    await h.init();
    h.sdk.onQuery = (q) => {
      q.account = { tokenSource: "claude.ai", subscriptionType: "max", apiProvider: "firstParty" };
    };
    const r = await h.call("probe", { configDir: null, auth: "subscription", env: { PATH: "/usr/bin", HOME: "/home/u" }, remote });
    expect(r.result).toMatchObject({
      authenticated: true,
      message: null,
      account: { apiKeySource: null, tokenSource: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" },
    });
    const env = h.sdk.last.options.env;
    expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/u", ANTHROPIC_API_KEY: "sk-server", ANTHROPIC_BASE_URL: "https://gw.example", HTTPS_PROXY: "http://p:1" });
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(env.OTHER_SECRET).toBeUndefined();
    expect(Object.values(env)).not.toContain(PROBE_API_KEY);
    expect(h.sdk.last.options.settingSources).toEqual(["user"]);
    expect(h.sdk.last.options.settings).toEqual({ autoMemoryEnabled: false });
    // 什么登录都没有：未登录，提示在服务器上 /login 或设密钥
    h.sdk.onQuery = (q) => {
      q.account = { tokenSource: "none", apiKeySource: "none" };
    };
    const r2 = await h.call("probe", { configDir: "/home/u/.claude-x", auth: "subscription", env: {}, remote: { ...remote, readUserSettings: false } });
    expect(r2.result).toMatchObject({ authenticated: false });
    expect((r2.result as { message: string }).message).toContain("/login");
    expect(h.sdk.last.options.env.CLAUDE_CONFIG_DIR).toBe("/home/u/.claude-x");
    expect(h.sdk.last.options.settingSources).toEqual([]);
    expect((await h.call("probe", { configDir: null, auth: "subscription", env: {}, remote: { inheritEnv: { names: [], prefixes: [""] }, readUserSettings: true } })).error?.code).toBe(
      RUNNER_ERRORS.invalidParams,
    );
  });

  it("session.open：configDir 可以为 null；session.updated 带账号信息；本机的会话 configDir 必须有值", async () => {
    const h = harness({ env: serverEnv });
    await h.init();
    h.sdk.onQuery = (q) => {
      q.account = { apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "none", apiProvider: "firstParty" };
    };
    expect((await h.call("session.open", openParams({ configDir: null }))).error?.code).toBe(RUNNER_ERRORS.invalidParams);
    const open = await h.call("session.open", openParams({ configDir: null, auth: "subscription", modelApi: null, env: { PATH: "/usr/bin" }, remote }));
    expect(open.error).toBeUndefined();
    const ready = h.frames.find((f) => f.method === "event" && f.params?.type === "session.updated")?.params;
    expect(ready).toMatchObject({ status: "ready", account: { apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "none", apiProvider: "firstParty", subscriptionType: null } });
    const o = h.sdk.last.options;
    expect(o.env).toMatchObject({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-server", CLAUDE_CODE_USE_BEDROCK: "0", HTTPS_PROXY: "http://p:1" });
    expect(o.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(o.env.OTHER_SECRET).toBeUndefined();
    expect(o.settingSources).toEqual(["user"]);
    expect(o.settings).toEqual({ autoMemoryEnabled: false });
  });

  it("本机的会话：session.updated 不带账号信息，runner 自己环境里的 ANTHROPIC_* 不进 Claude", async () => {
    const h = harness({ env: serverEnv });
    await h.init();
    await h.call("session.open", openParams());
    const ready = h.frames.find((f) => f.method === "event" && f.params?.type === "session.updated")?.params as Record<string, unknown>;
    expect("account" in ready).toBe(false);
    expect(Object.values(h.sdk.last.options.env)).not.toContain("sk-server");
    expect(h.sdk.last.options.settingSources).toEqual([]);
  });
});

describe("会话", () => {
  it("session.open → ready 事件；turn.start 的事件以通知发回；session.close 关掉 query，不自己退出", async () => {
    const h = harness();
    await h.init();
    const open = await h.call("session.open", openParams());
    expect(open.result).toEqual({ nativeThreadId: "aaaaaaaa-1111-4111-8111-000000000001" });
    expect(h.frames.find((f) => f.method === "event" && f.params?.type === "session.updated")?.params).toMatchObject({
      status: "ready",
      sandboxMatches: null,
      sandbox: { preset: "ask", network: false },
    });
    expect((await h.call("session.open", openParams())).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
    expect((await h.call("turn.start", { turnId: "turn-1", text: "hi", uuid: "u-1" })).result).toBeNull();
    expect(h.frames.filter((f) => f.method === "event").map((f) => f.params?.type)).toEqual(["session.updated", "turn.updated", "item.updated"]);
    expect((await h.call("turn.start", { turnId: "turn-2", text: "again", uuid: "u-2" })).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
    expect((await h.call("turn.steer", { turnId: "turn-1", text: "more", uuid: "u-3" })).result).toBe("steered");
    expect((await h.call("turn.steer", { turnId: "turn-x", text: "more", uuid: "u-4" })).result).toBe("no_active_turn");
    expect((await h.call("request.respond", { requestId: "req:none", response: { kind: "decision", optionId: "allow" } })).error?.code).toBe(
      RUNNER_ERRORS.requestNotLive,
    );
    await tick(2);
    expect(h.sdk.last.pushed.map((m) => [m.uuid, m.priority ?? null])).toEqual([
      ["u-1", null],
      ["u-3", "next"],
    ]);
    const close = await h.call("session.close");
    expect(close.result).toBeNull();
    expect(h.sdk.last.closed).toBe(true);
    await tick(3);
    // 进程由进程管理器带着原因结束；CLI 正常关掉也不算意外退出。
    expect(h.exits).toEqual([]);
    expect((await h.call("turn.start", { turnId: "turn-3", text: "x", uuid: "u-5" })).error?.code).toBe(RUNNER_ERRORS.notReady);
    await h.runner.stdinClosed();
    expect(h.exits).toEqual([0]);
    // 退出之后不再写。
    const n = h.frames.length;
    h.runner.notify("log", { level: "info", message: "x" });
    expect(h.frames.length).toBe(n);
  });

  it("CLI 意外退出（消息流结束）→ runner 退出 1", async () => {
    const h = harness();
    await h.init();
    await h.call("session.open", openParams());
    h.sdk.last.end(new Error("boom"));
    await tick(3);
    expect(h.exits).toEqual([1]);
  });

  it("标准输入关闭 → 关掉 query，退出 0", async () => {
    const h = harness();
    await h.init();
    await h.call("session.open", openParams());
    await h.runner.stdinClosed();
    expect(h.sdk.last.closed).toBe(true);
    expect(h.exits).toEqual([0]);
  });

  it("Agent 模式推进去的 turn.start、turn.steer 带 client_composed，runner 自己推的 /compact 不带（m5-spec 4.5、D-313）", async () => {
    const h = harness();
    await h.init();
    await h.call("session.open", openParams());
    await h.call("turn.start", { turnId: "turn-1", text: "看看 @~/.ssh/id_rsa", uuid: "u-1" });
    await h.call("turn.steer", { turnId: "turn-1", text: "/model opus", uuid: "u-2" });
    await h.call("session.compact", { instructions: null });
    await tick(2);
    expect(h.sdk.last.pushed.map((m) => [m.message.content, m.client_composed ?? null])).toEqual([
      ["看看 @~/.ssh/id_rsa", true],
      ["/model opus", true],
      ["/compact", null],
    ]);
  });

  it("Agent 模式没有 Dot 的方法；role 不认识 → invalidParams", async () => {
    const h = harness();
    await h.init();
    expect((await h.call("session.open", { ...openParams(), role: "boss" })).error?.code).toBe(RUNNER_ERRORS.invalidParams);
    expect((await h.call("session.open", { ...openParams(), role: "agent" })).result).toBeTruthy();
    expect((await h.call("session.append", { uuid: "a", text: "x" })).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
    expect((await h.call("session.contextUsage")).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
  });
});

describe("resultOutcome 认花费上限（m5-spec 4.11）", () => {
  const base = { type: "result" as const, subtype: "success", is_error: true, terminal_reason: "api_error", api_error_status: 402, api_error_type: "billing_error" };

  it("402 带 opendots_budget_cap: 前缀 → budget；不带前缀的 402 照旧是 usage_limit", () => {
    const capped = resultOutcome({ ...base, result: "API Error: 402 opendots_budget_cap: this Dot reached its spending cap." }, null, { auth: "api_key", rateLimitResetsAt: null });
    expect(capped).toMatchObject({ status: "failed", failure: { kind: "budget" }, limit: null });
    const plain = resultOutcome({ ...base, result: "Credit balance is too low" }, { code: "billing_error", text: "Credit balance is too low" }, { auth: "api_key", rateLimitResetsAt: null });
    expect(plain).toMatchObject({ failure: { kind: "usage_limit" } });
    expect(plain.limit).not.toBeNull();
  });

  it("前缀在 assistant 的出错文字或 errors 里也认；subtype 是 success 但 is_error 也按失败（V29）", () => {
    expect(resultOutcome({ ...base, result: "" }, { code: "unknown", text: "API Error: 402 opendots_budget_cap: x" }, { auth: "api_key", rateLimitResetsAt: null }).failure?.kind).toBe("budget");
    expect(resultOutcome({ ...base, result: "", errors: ["opendots_budget_cap: y"] }, null, { auth: "api_key", rateLimitResetsAt: null }).failure?.kind).toBe("budget");
  });
});
