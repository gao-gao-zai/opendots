// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 线程的参数（m5-spec 3.2、3.3、3.5、3.9、12.2）：buildDotThreadParams 的快照（27 个特性、模型目录、权限配置整个拒绝 :root、
// untrusted）、恢复和临时摘要线程、关闭插件和 Apps、config/read 的指纹和特性名单、开线程前的配置检查。
import { describe, expect, it } from "vitest";
import { ENV_EXCLUDE } from "./config.ts";
import {
  DOT_FEATURES_FORCED,
  DOT_FEATURES_OFF,
  buildDotThreadResumeParams,
  buildDotThreadStartParams,
  buildSummaryThreadParams,
  dotAppServerArgs,
  dotConfigFingerprint,
  dotConfigProblem,
  readDotConfigFacts,
  unlistedEnabledFeatures,
  type DotThreadInput,
} from "./dot-config.ts";

const INPUT: DotThreadInput = {
  cwd: "/data/dots/dot_1/codex/work",
  developerInstructions: "你是 OpenDots 的总管 Dot。",
  model: "gpt-5.5",
  effort: "high",
  mcp: { url: "http://127.0.0.1:7999/dot-mcp", token: "abc123" },
  toolTimeoutSec: 120,
  userMcpServers: ["github", "files"],
  modelCatalogJson: "/data/dots/codex-catalog/0.169.0.json",
  autoCompactTokenLimit: 232_560,
  tmpDir: "/data/dots/dot_1/codex/tmp",
};

const CONFIG = {
  model_reasoning_effort: "high",
  shell_environment_policy: { inherit: "core", ignore_default_excludes: false, exclude: [...ENV_EXCLUDE], set: { TMPDIR: "/data/dots/dot_1/codex/tmp" } },
  permissions: { opendots_dot: { extends: ":read-only", filesystem: { ":root": "deny" }, network: { enabled: false } } },
  default_permissions: "opendots_dot",
  include_environment_context: false,
  include_apps_instructions: false,
  project_doc_max_bytes: 0,
  memories: { generate_memories: false, use_memories: false },
  skills: { include_instructions: false },
  features: { ...Object.fromEntries(DOT_FEATURES_OFF.map((f) => [f, false])), mentions_v2: true },
  web_search: "disabled",
  tools: { experimental_request_user_input: { enabled: false } },
  model_catalog_json: "/data/dots/codex-catalog/0.169.0.json",
  model_auto_compact_token_limit: 232_560,
  mcp_servers: {
    github: { enabled: false },
    files: { enabled: false },
    opendots_dot: {
      url: "http://127.0.0.1:7999/dot-mcp",
      http_headers: { Authorization: "Bearer abc123" },
      default_tools_approval_mode: "approve",
      tool_timeout_sec: 120,
      startup_timeout_sec: 20,
      omit_tools_from: ["code_mode", "deferred"],
    },
  },
};

describe("buildDotThreadParams（m5-spec 3.2、3.3）", () => {
  it("thread/start 的快照：untrusted、不传 sandbox、权限配置整个拒绝 :root、27 个特性关、模型目录、你的 MCP 服务逐个关", () => {
    const p = buildDotThreadStartParams(INPUT);
    expect(p).toEqual({
      cwd: INPUT.cwd,
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      developerInstructions: INPUT.developerInstructions,
      model: "gpt-5.5",
      ephemeral: false,
      config: CONFIG,
    });
    expect(DOT_FEATURES_OFF).toHaveLength(27);
    expect(Object.keys(DOT_FEATURES_FORCED)).toHaveLength(28);
    expect((p.config as { features: Record<string, unknown> }).features.apps).toBe(false);
    expect((p.config as { features: Record<string, unknown> }).features.wake_on_agent_messages).toBe(false);
    // 已经废弃的 web_search_request 不下发（下发就推 deprecationNotice）；联网搜索靠 web_search = "disabled"（3.3 实现注）。
    expect((p.config as { features: Record<string, unknown> }).features).not.toHaveProperty("web_search_request");
    expect((p.config as { web_search: unknown }).web_search).toBe("disabled");
    expect(p).not.toHaveProperty("sandbox");
    expect(p).not.toHaveProperty("baseInstructions");
    // 0 核对去掉的两项：tools.update_plan 让 thread/start 失败，tools.web_search 不起作用。
    expect(p.config).not.toHaveProperty("tools.update_plan");
    expect((p.config as { tools: Record<string, unknown> }).tools).not.toHaveProperty("web_search");
  });

  it.each(["C:\\data\\dots\\dot_1\\codex\\work", "D:\\dots\\work", "\\\\server\\share\\dots\\work"])("Windows 工作目录 %s 的新建、恢复和摘要都拒绝全部根路径", (cwd) => {
    const input = { ...INPUT, cwd };
    const { mcp: _mcp, ...summary } = input;
    for (const p of [buildDotThreadStartParams(input), buildDotThreadResumeParams(input, "thr_win"), buildSummaryThreadParams(summary)]) {
      expect(p.config?.permissions).toEqual(CONFIG.permissions);
      expect(p.config?.default_permissions).toBe("opendots_dot");
      expect(p).not.toHaveProperty("sandbox");
    }
  });

  it("没有模型、强度、阈值、目录时不下发对应的键（用 Codex 默认）", () => {
    const p = buildDotThreadStartParams({ ...INPUT, model: null, effort: null, autoCompactTokenLimit: null, modelCatalogJson: null, tmpDir: null });
    expect(p).not.toHaveProperty("model");
    expect(p.config).not.toHaveProperty("model_reasoning_effort");
    expect(p.config).not.toHaveProperty("model_auto_compact_token_limit");
    expect(p.config).not.toHaveProperty("model_catalog_json");
    expect((p.config as { shell_environment_policy: { set: unknown } }).shell_environment_policy.set).toEqual({});
  });

  it("thread/resume 整套重发，带新凭据，excludeTurns（3.10）", () => {
    const p = buildDotThreadResumeParams({ ...INPUT, mcp: { url: INPUT.mcp!.url, token: "new" } }, "thr_1");
    expect(p).toMatchObject({ threadId: "thr_1", excludeTurns: true, approvalPolicy: "untrusted", developerInstructions: INPUT.developerInstructions });
    expect((p.config as typeof CONFIG).mcp_servers.opendots_dot.http_headers).toEqual({ Authorization: "Bearer new" });
    expect({ ...(p.config as typeof CONFIG), mcp_servers: null }).toEqual({ ...CONFIG, mcp_servers: null });
  });

  it("临时摘要线程（3.9）：ephemeral、不挂 OpenDots 的 MCP、你的服务全关、工具全关、只读、untrusted", () => {
    const { mcp: _mcp, ...rest } = INPUT;
    const p = buildSummaryThreadParams({ ...rest, developerInstructions: "SUMMARY" });
    expect(p).toMatchObject({ ephemeral: true, approvalPolicy: "untrusted", developerInstructions: "SUMMARY" });
    const c = p.config as typeof CONFIG;
    expect(c.mcp_servers).toEqual({ github: { enabled: false }, files: { enabled: false } });
    expect(c.features).toEqual(CONFIG.features);
    expect(c.model_catalog_json).toBe(CONFIG.model_catalog_json);
    expect(c.permissions).toEqual(CONFIG.permissions);
  });

  it("Dot 的 app-server 在读取配置前关闭插件和 Apps", () => {
    expect(dotAppServerArgs("linux", null)).toEqual(["app-server", "--disable", "plugins", "--disable", "apps"]);
    expect(dotAppServerArgs("win32", "elevated")).toEqual(["app-server", "-c", 'windows.sandbox="elevated"', "--disable", "plugins", "--disable", "apps"]);
  });
});

describe("config/read 的指纹和配置检查（m5-spec 3.3、3.5）", () => {
  const base = { model: "gpt-5.5", model_provider: "openai", features: { steer: true }, mcp_servers: { b: { url: "x" }, a: { command: "y" } }, include_x: true, approval_policy: "never" };

  it("指纹只看影响工具的键：键的先后、MCP 服务的内容不影响；名单、特性、include_*、提供方变了就变", () => {
    const fp = dotConfigFingerprint(base);
    expect(fp).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(dotConfigFingerprint({ approval_policy: "on-request", mcp_servers: { a: { command: "z" }, b: {} }, include_x: true, features: { steer: true }, model_provider: "openai", model: "o" })).toBe(fp);
    expect(dotConfigFingerprint({ ...base, mcp_servers: { ...base.mcp_servers, c: {} } })).not.toBe(fp);
    expect(dotConfigFingerprint({ ...base, features: { steer: false } })).not.toBe(fp);
    expect(dotConfigFingerprint({ ...base, include_x: false })).not.toBe(fp);
    expect(dotConfigFingerprint({ ...base, model_provider: "mine" })).not.toBe(fp);
  });

  it("读出提供方、窗口、阈值、MCP 名单、保留的名字；开着的特性只算你明确写了的", () => {
    const facts = readDotConfigFacts({
      config: { ...base, model_context_window: 258_400, model_auto_compact_token_limit: 0, mcp_servers: { opendots_dot: {}, github: {} }, features: { steer: true, js_repl: true, apps: { enabled: false }, web_search_cached: {} } },
      origins: { "features.js_repl": {}, "features.web_search_cached.mode": {}, "features.apps": {} },
    });
    expect(facts).toMatchObject({ model: "gpt-5.5", modelProvider: "openai", modelContextWindow: 258_400, autoCompactTokenLimit: null, mcpServers: ["github", "opendots_dot"], reservedMcpServers: ["opendots_dot"] });
    expect(facts.enabledFeatures).toEqual(["js_repl", "web_search_cached"]);
    // 没有 origins：开着的全算。
    expect(readDotConfigFacts({ config: { features: { steer: true } } }).enabledFeatures).toEqual(["steer"]);
  });

  it("开线程前：保留的服务名、名单外的特性都不开；强制设置的特性不算；没核对过的版本名单为空", () => {
    const facts = (o: Partial<ReturnType<typeof readDotConfigFacts>>) => ({ ...readDotConfigFacts({ config: {} }), ...o });
    expect(dotConfigProblem(facts({ reservedMcpServers: ["opendots_agent"] }), "0.169.0")).toContain("opendots_agent，这是 OpenDots 保留的名字");
    expect(dotConfigProblem(facts({ enabledFeatures: ["steer", "js_repl", "unified_exec"] }), "0.169.0")).toBeNull();
    expect(dotConfigProblem(facts({ enabledFeatures: ["brand_new_feature"] }), "0.169.0")).toBe("你在 Codex 里开了 brand_new_feature，Dot 不能跑在这个配置上");
    expect(dotConfigProblem(facts({ enabledFeatures: ["steer"] }), "0.170.0")).toBe("你在 Codex 里开了 steer，Dot 不能跑在这个配置上（Codex 0.170.0 还没核对过哪些特性不加工具）");
    expect(dotConfigProblem(facts({ enabledFeatures: [] }), "0.170.0")).toBeNull();
    expect(dotConfigProblem(facts({ enabledFeatures: ["wake_on_agent_messages"] }), "0.171.0-alpha.13")).toBeNull();
    expect(unlistedEnabledFeatures(["wake_on_agent_messages", "brand_new_feature"], "0.171.0-alpha.13")).toEqual(["brand_new_feature"]);
    expect(unlistedEnabledFeatures(["fast_mode", "unknown_feature"], "0.180.0-alpha.5.1")).toEqual(["unknown_feature"]);
    expect(unlistedEnabledFeatures(["fast_mode"], "0.180.0-alpha.5.2")).toEqual(["fast_mode"]);
    expect(unlistedEnabledFeatures(["mentions_v2", "shell_tool", "rollout_budget"], "0.169.0")).toEqual(["rollout_budget"]);
    // 老版本开联网搜索的写法（[features] web_search_request = true）：不再强制关，但在已知不加工具的名单里，照样能开（3.3 实现注）。
    expect(unlistedEnabledFeatures(["web_search_request", "web_search_cached"], "0.169.0")).toEqual([]);
  });
});
