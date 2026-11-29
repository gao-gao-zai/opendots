// SPDX-License-Identifier: MIT
// query 参数的构造（m4-spec 5.5、3.2、12.3 第 1 项）。
import { describe, expect, it } from "vitest";
import {
  ALWAYS_DISALLOWED_TOOLS,
  buildClaudeEnv,
  buildDotEnv,
  buildQueryOptions,
  checkDotInit,
  CLAUDE_MD_HINT,
  disallowedToolsFor,
  dotDisallowedTools,
  inheritedEnv,
  isDotForbiddenEnv,
  permissionModeFor,
} from "../src/options.ts";
import { classifyClaudeAccount } from "../src/protocol.ts";
import { openParams } from "./replay.ts";

const canUseTool = async () => ({ behavior: "allow" as const });

describe("buildQueryOptions", () => {
  it("不读任何配置文件，固定参数一个不少", () => {
    const o = buildQueryOptions(openParams(), { executablePath: "/opt/claude", isRoot: false, canUseTool });
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.includePartialMessages).toBe(true);
    expect(o.mcpServersDelivery).toBe("initialize");
    expect(o.mcpServers).toEqual({
      opendots: { type: "http", url: "http://127.0.0.1:5000/mcp", headers: { Authorization: "Bearer tok-mcp" }, alwaysLoad: true },
    });
    expect(o.allowedTools).toEqual(["mcp__opendots__submit_report"]);
    expect(o.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: `DEV\n\n${CLAUDE_MD_HINT}` });
    expect(o.cwd).toBe("/work");
    expect(o.additionalDirectories).toEqual(["/data/tmp/agt_1"]);
    expect(o.sessionId).toBe("aaaaaaaa-1111-4111-8111-000000000001");
    expect(o.resume).toBeUndefined();
    expect(o.pathToClaudeCodeExecutable).toBe("/opt/claude");
    expect(o.canUseTool).toBe(canUseTool);
    expect(o.model).toBe("claude-sonnet-5-5");
    for (const t of ALWAYS_DISALLOWED_TOOLS) expect(o.disallowedTools).toContain(t);
    expect(ALWAYS_DISALLOWED_TOOLS).toHaveLength(12);
  });

  it("恢复时传 resume，不传 sessionId；其余照样重传", () => {
    const o = buildQueryOptions(openParams({ resume: { nativeThreadId: "sess-old" } }), { executablePath: null, isRoot: false, canUseTool });
    expect(o.resume).toBe("sess-old");
    expect(o.sessionId).toBeUndefined();
    expect(o.pathToClaudeCodeExecutable).toBeUndefined();
    expect(o.mcpServers?.opendots).toBeDefined();
    expect(o.canUseTool).toBe(canUseTool);
  });

  it("思考强度只认 SDK 的五档", () => {
    expect(buildQueryOptions(openParams({ reasoningEffort: "high" }), { executablePath: null, isRoot: false, canUseTool }).effort).toBe("high");
    expect(buildQueryOptions(openParams({ reasoningEffort: "bogus" }), { executablePath: null, isRoot: false, canUseTool }).effort).toBeUndefined();
  });

  it("每个档位照 3.2 对应", () => {
    expect(permissionModeFor("read_only")).toBe("default");
    expect(permissionModeFor("ask")).toBe("default");
    expect(permissionModeFor("workspace_write")).toBe("acceptEdits");
    expect(permissionModeFor("full_access")).toBe("bypassPermissions");
    expect(disallowedToolsFor("read_only", true)).toEqual(expect.arrayContaining(["Edit", "Write", "NotebookEdit"]));
    expect(disallowedToolsFor("read_only", true)).not.toContain("WebFetch");
    expect(disallowedToolsFor("ask", false)).toEqual(expect.arrayContaining(["WebFetch", "WebSearch"]));
    expect(disallowedToolsFor("ask", false)).not.toContain("Edit");
    expect(disallowedToolsFor("workspace_write", true)).toEqual([...ALWAYS_DISALLOWED_TOOLS]);
    const full = buildQueryOptions(openParams({ preset: "full_access" }), { executablePath: null, isRoot: true, canUseTool });
    expect(full.permissionMode).toBe("bypassPermissions");
    expect(full.allowDangerouslySkipPermissions).toBe(true);
    expect(full.env.IS_SANDBOX).toBe("1");
    const ww = buildQueryOptions(openParams({ preset: "workspace_write" }), { executablePath: null, isRoot: true, canUseTool });
    expect(ww.allowDangerouslySkipPermissions).toBeUndefined();
    expect(ww.env.IS_SANDBOX).toBeUndefined();
    // 不是 root 时完全访问也不设 IS_SANDBOX。
    expect(buildQueryOptions(openParams({ preset: "full_access" }), { executablePath: null, isRoot: false, canUseTool }).env.IS_SANDBOX).toBeUndefined();
  });
});

describe("buildClaudeEnv", () => {
  it("从核心给的白名单开始，只加 Claude 自己的变量；不碰 runner 自己的环境", () => {
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-parent-should-not-leak";
    process.env.OPENAI_API_KEY = "sk-openai-parent";
    try {
      const env = buildClaudeEnv(openParams(), false);
      expect(env).toEqual({
        PATH: "/usr/bin:/bin",
        HOME: "/home/u",
        LANG: "C.UTF-8",
        TMPDIR: "/data/tmp/agt_1",
        CLAUDE_CONFIG_DIR: "/data/agents/abc/claude",
        ANTHROPIC_API_KEY: "tok-proxy",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:6000/p/rt:claude",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_AGENT_SDK_CLIENT_APP: "opendots/0.1.0",
      });
      expect(Object.values(env)).not.toContain("sk-parent-should-not-leak");
      expect(Object.keys(env).filter((k) => k.endsWith("_API_KEY"))).toEqual(["ANTHROPIC_API_KEY"]);
      expect(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
      delete process.env.OPENAI_API_KEY;
    }
  });

  it("订阅登录：不设 ANTHROPIC_*，连核心误给的也去掉；配置目录用条目的", () => {
    const env = buildClaudeEnv(
      openParams({ auth: "subscription", modelApi: null, configDir: "/data/claude/rt_x/config", env: { PATH: "/bin", ANTHROPIC_BASE_URL: "http://evil" } }),
      false,
    );
    expect(Object.keys(env).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([]);
    expect(env.CLAUDE_CONFIG_DIR).toBe("/data/claude/rt_x/config");
    expect(buildQueryOptions(openParams({ auth: "subscription", modelApi: null }), { executablePath: null, isRoot: false, canUseTool }).settings).toEqual({
      autoMemoryEnabled: false,
    });
    expect(buildQueryOptions(openParams(), { executablePath: null, isRoot: false, canUseTool }).settings).toBeUndefined();
  });

  it("关了代理：真密钥由核心放进 env，原样保留（第 15 节第 1 条的例外）", () => {
    const env = buildClaudeEnv(openParams({ modelApi: null, env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-real-proxy-off" } }), false);
    expect(env.ANTHROPIC_API_KEY).toBe("sk-real-proxy-off");
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("关了代理时核心给的 ANTHROPIC_BASE_URL 也保留；代理的空值不覆盖已有的", () => {
    const env = buildClaudeEnv(
      openParams({ modelApi: null, env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-real", ANTHROPIC_BASE_URL: "https://gw.example.com" } }),
      false,
    );
    expect(env.ANTHROPIC_API_KEY).toBe("sk-real");
    expect(env.ANTHROPIC_BASE_URL).toBe("https://gw.example.com");
    const env2 = buildClaudeEnv(openParams({ modelApi: { baseUrl: "", token: "" }, env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-real" } }), false);
    expect(env2.ANTHROPIC_API_KEY).toBe("sk-real");
    expect(env2.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("核心给的 IS_SANDBOX、CLAUDE_CONFIG_DIR 不算数", () => {
    const env = buildClaudeEnv(openParams({ env: { PATH: "/bin", IS_SANDBOX: "1", CLAUDE_CONFIG_DIR: "/elsewhere" } }), true);
    expect(env.IS_SANDBOX).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBe("/data/agents/abc/claude");
  });
});

describe("服务器上的（m7-spec 8.2）", () => {
  it("inheritedEnv：只挑名字和前缀对得上的，CLAUDE_CONFIG_DIR、IS_SANDBOX 不挑；本机的会话一个不挑", () => {
    const own = { ANTHROPIC_API_KEY: "k", CLAUDE_CODE_X: "1", HTTPS_PROXY: "p", CLAUDE_CONFIG_DIR: "/c", IS_SANDBOX: "1", OTHER: "o", UNDEF: undefined };
    const remote = { inheritEnv: { names: ["HTTPS_PROXY", "IS_SANDBOX"], prefixes: ["ANTHROPIC_", "CLAUDE_"] }, readUserSettings: false };
    expect(inheritedEnv(remote, own)).toEqual({ ANTHROPIC_API_KEY: "k", CLAUDE_CODE_X: "1", HTTPS_PROXY: "p" });
    expect(inheritedEnv(null, own)).toEqual({});
    expect(inheritedEnv(undefined, own)).toEqual({});
  });

  it("buildClaudeEnv：继承的盖过核心给的，不按订阅去掉 ANTHROPIC_*，不填代理地址；configDir 为 null 不设", () => {
    const p = openParams({
      auth: "subscription",
      configDir: null,
      modelApi: { baseUrl: "http://127.0.0.1:1/p/x", token: "proxy-token" },
      env: { PATH: "/usr/bin", ANTHROPIC_MODEL: "from-core" },
      remote: { inheritEnv: { names: [], prefixes: ["ANTHROPIC_"] }, readUserSettings: true },
    });
    const env = buildClaudeEnv(p, false, { ANTHROPIC_MODEL: "from-server", ANTHROPIC_API_KEY: "sk-server" });
    expect(env).toMatchObject({ PATH: "/usr/bin", ANTHROPIC_MODEL: "from-server", ANTHROPIC_API_KEY: "sk-server" });
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    const o = buildQueryOptions(p, { executablePath: null, isRoot: false, canUseTool, inherited: {} });
    expect(o.settingSources).toEqual(["user"]);
    expect(o.settings).toEqual({ autoMemoryEnabled: false });
  });

  it("classifyClaudeAccount：API 密钥、第三方接口按密钥算；claude.ai 登录、订阅类型按订阅；都没有不知道", () => {
    expect(classifyClaudeAccount({ apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "none" })).toBe("api_key");
    expect(classifyClaudeAccount({ tokenSource: "ANTHROPIC_AUTH_TOKEN" })).toBe("api_key");
    expect(classifyClaudeAccount({ apiProvider: "bedrock", tokenSource: "claude.ai" })).toBe("api_key");
    expect(classifyClaudeAccount({ tokenSource: "claude.ai", apiProvider: "firstParty" })).toBe("subscription");
    expect(classifyClaudeAccount({ tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" })).toBe("subscription");
    expect(classifyClaudeAccount({ subscriptionType: "max" })).toBe("subscription");
    // 两样都有按密钥算（多记总比漏记安全）
    expect(classifyClaudeAccount({ apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "claude.ai" })).toBe("api_key");
    expect(classifyClaudeAccount({ tokenSource: "none", apiKeySource: "none" })).toBe("unknown");
    expect(classifyClaudeAccount(null)).toBe("unknown");
  });
});

describe("Dot 模式的环境变量和 init 核对（m5-spec 4.3、4.4）", () => {
  const input = {
    env: {
      PATH: "/bin",
      DISABLE_COMPACT: "1",
      CLAUDE_CODE_SLEEP_COMPACT_X: "1",
      CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL: "5m",
      DISABLE_PROMPT_CACHING: "1",
      ENABLE_PROMPT_CACHING_1H: "1",
      IS_SANDBOX: "1",
    },
    auth: "api_key" as const,
    tmpDir: null,
    configDir: "/c",
    modelApi: null,
    clientApp: "opendots/x",
  };

  it("buildDotEnv：加两个禁用变量和缓存时长，去掉关压缩、盖过缓存的；缓存时长只认 1h、5m", () => {
    const env = buildDotEnv(input, "1h");
    expect(env).toMatchObject({ PATH: "/bin", CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1", ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", CLAUDE_CONFIG_DIR: "/c" });
    for (const k of Object.keys(input.env)) if (k !== "PATH") expect(env[k]).toBeUndefined();
    for (const k of Object.keys(env)) if (k !== "CLAUDE_CODE_PROMPT_CACHE_TTL") expect(isDotForbiddenEnv(k)).toBe(false);
    expect(() => buildDotEnv(input, "1H" as "1h")).toThrow();
    expect(() => buildDotEnv(input, "3600" as "1h")).toThrow();
    expect(buildDotEnv(input, "5m").CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("5m");
  });

  it("dotDisallowedTools：核心给的在前，并上 22 个自带工具和一直禁用的 12 个，去重", () => {
    const list = dotDisallowedTools(["Bash", "Foo"]);
    expect(list.slice(0, 2)).toEqual(["Bash", "Foo"]);
    expect(new Set(list).size).toBe(list.length);
    expect(dotDisallowedTools([])).toHaveLength(24);
  });

  it("checkDotInit：工具多了、清单缺了、权限模式不对、MCP 没连上都不过", () => {
    const allowed = new Set(["mcp__opendots_dot__a"]);
    const init = (o: Record<string, unknown>) => ({
      type: "system",
      subtype: "init",
      tools: ["mcp__opendots_dot__a"],
      permissionMode: "dontAsk",
      mcp_servers: [{ name: "opendots_dot", status: "connected" }],
      ...o,
    });
    expect(checkDotInit(init({}), allowed, "opendots_dot")).toBeNull();
    expect(checkDotInit(init({ tools: [] }), allowed, "opendots_dot")).toBeNull();
    expect(checkDotInit(init({ tools: ["mcp__opendots_dot__a", "Read"] }), allowed, "opendots_dot")).toMatchObject({
      code: "dot_tools_not_locked",
      message: expect.stringContaining("Read"),
    });
    expect(checkDotInit(init({ tools: undefined }), allowed, "opendots_dot")?.code).toBe("dot_tools_not_locked");
    expect(checkDotInit(init({ tools: ["mcp__opendots_dot__a", 3] }), allowed, "opendots_dot")?.code).toBe("dot_tools_not_locked");
    expect(checkDotInit(init({ permissionMode: "bypassPermissions" }), allowed, "opendots_dot")?.code).toBe("dot_tools_not_locked");
    expect(checkDotInit(init({ mcp_servers: [{ name: "opendots_dot", status: "pending" }] }), allowed, "opendots_dot")?.code).toBe("mcp_not_connected");
    expect(checkDotInit(init({ mcp_servers: [] }), allowed, "opendots_dot")?.code).toBe("mcp_not_connected");
    // oneshot.run：不挂 MCP，工具必须为空
    expect(checkDotInit(init({ tools: [], mcp_servers: [] }), new Set(), null)).toBeNull();
    expect(checkDotInit(init({ tools: ["mcp__opendots_dot__a"], mcp_servers: [] }), new Set(), null)?.code).toBe("dot_tools_not_locked");
  });
});
