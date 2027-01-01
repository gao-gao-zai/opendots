// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 线程的参数（m5-spec 3.2、3.3、3.5、3.9），和 Agent 的线程参数（config.ts）分开写，Agent 的路径一字不改。
// 每次 thread/start、thread/resume 都整套下发（D-162 第 1 点）。写法照 0 核对（docs/spikes/m5-checks.md）定下来的：
// - 权限配置 opendots_dot：继承 :read-only，用 :root 拒绝读取所有根路径，断网（V51）；审批 untrusted，不传 sandbox；
// - 关掉 Codex 自己加的上下文（V7）；27 个特性关、mentions_v2 开、web_search = "disabled"、request_user_input 关（V1）；
// - 模型目录 model_catalog_json（V1、V1C，dot-catalog.ts 生成）；
// - OpenDots 的 MCP 服务 opendots_dot 带 http_headers、default_tools_approval_mode、omit_tools_from（V13、V49）；
// - 你配的 MCP 服务逐个 enabled = false（V6：按键合并，不是整表替换）。
//
// 配置指纹（第 3.3 节）：从 config/read 的生效配置里取会影响工具的键（features、tools、profile、model_provider、
// model_catalog_json、所有 include_* 键、mcp_servers 的名单），按键排序后的 JSON 取 sha256。
// 两边怎么做到可比：dotToolCheck 的临时 app-server 先**不带**模型提供方的覆盖起一次（只带 --disable plugins，和 Dot 的
// app-server 一样），在复制过去的 config.toml 上读 config/read 算指纹；再带上覆盖另起一次跑核对。Dot 的 app-server 在你的
// CODEX_HOME 上读同一份 config.toml，指纹一样。config.toml 以外的配置（比如 CODEX_HOME 里的 managed_config.toml）没有复制，
// 两边会不一样：驱动强制重跑一次核对仍对不上时，拒绝开线程（config_rejected），写明原因，不会来回重跑。
import { createHash } from "node:crypto";
import { AGENT_MCP_SERVER_NAME, DOT_MCP_SERVER_NAME } from "@opendots/contracts";
import type { JsonValue } from "../gen/0.169.0/serde_json/JsonValue.ts";
import { ENV_EXCLUDE, appServerArgs, type SandboxExpectation } from "./config.ts";
import type { ParamsOf } from "./protocol.ts";

/** Dot 线程的权限配置名（第 3.2 节）。 */
export const DOT_PERMISSION_PROFILE = "opendots_dot";

/** 平台保留的 MCP 服务名：你的配置里有这两个名字，Dot 不能跑（第 3.5 节）。 */
export const RESERVED_MCP_SERVER_NAMES: readonly string[] = [DOT_MCP_SERVER_NAME, AGENT_MCP_SERVER_NAME];

/**
 * 第 3.3 节强制关掉的 27 个特性（0.169.0，V1、V52，另关闭内置 Apps 和原生 Agent 消息唤醒）。D-310 原来还有 web_search_request：0.169.0 上它已经废弃，
 * 下发（哪怕是 false）就推一条 deprecationNotice；联网搜索只看 web_search = "disabled"，不下发它工具也一样（m5-spec 3.3 实现注）。
 */
export const DOT_FEATURES_OFF: readonly string[] = [
  "apply_patch_freeform",
  // ChatGPT 登录时会自动注册 codex_apps，Dot 只使用 OpenDots 的 MCP。
  "apps",
  "code_mode",
  "code_mode_only",
  "code_mode_only_strict_3p_tools",
  "code_mode_tool_search",
  "current_time_reminder",
  "default_mode_request_user_input",
  "deferred_executor",
  "executor_capability_discovery_v2",
  "goals",
  "js_repl",
  "mcp_2026_07_28",
  "memories",
  "multi_agent",
  "multi_agent_v2",
  "non_prefixed_mcp_tool_names",
  "plugins",
  "request_permissions_tool",
  "send_message_to_user_async",
  "shell_tool",
  "sleep_tool",
  "token_budget",
  "tool_search",
  "unified_exec",
  "view_image",
  // Dot 的消息由 OpenDots 投递，不使用 Codex 原生子 Agent 的会话唤醒。
  "wake_on_agent_messages",
];

/** Dot 线程强制设置的特性：27 个关，mentions_v2 开（关掉它 MCP 工具也没了）。 */
export const DOT_FEATURES_FORCED: Readonly<Record<string, boolean>> = Object.freeze({
  ...Object.fromEntries(DOT_FEATURES_OFF.map((f) => [f, false])),
  mentions_v2: true,
});

/**
 * 0.169.0 上逐个打开都不改工具的 189 个特性（m5-checks 附录的 188 个，V1 的 enableOnTop；加上 web_search_request：不再强制关以后
 * 离线核对过，你在 config.toml 里开着它，web_search = "disabled" 照样生效，工具不变，m5-spec 3.3 实现注）。不在名单里的：
 * 原核对时强制设置的 26 个（含 mentions_v2）和 rollout_budget（打开要带参数，没核对）。名单里的 plugins、apps、wake_on_agent_messages 也被强制关。
 */
const KNOWN_TOOLLESS_0_169_0 = `
agent_message_board agent_message_board_mcp analytics_plan_history api_key_cyber_access_programs
api_key_model_discovery app_server_websocket_compression apply_patch_preserve_line_endings
apply_patch_streaming_events apps apps_early_resource_discovery apps_mcp_path_override artifact
async_compaction async_compaction_root_only auth_elicitation background_paginated_rollout_migration
bedrock_setup_wizard browser_annotation_api browser_use browser_use_external browser_use_full_cdp_access
chronicle cli_daybreak cli_resume_account_check code_mode_buffered_exec code_mode_host code_mode_host_grpc
code_mode_host_output_truncation code_mode_interrupt code_mode_prewarm code_mode_tool_description_first
codex_apps_mcp_2026_07_28 codex_git_commit collaboration_modes command_sessions_world_state
compaction_image_budget computer_use concurrent_reasoning_summaries content_item_kinds context_management
credential_masking critical_path_timing cwd_relative_turn_diffs daemon_auto_start
daybreak_program_propagation defer_mailbox_preemption deferred_tool_world_state elevated_windows_sandbox
enable_fanout enable_mcp_apps enable_request_compression exec_permission_approvals
executed_tool_call_metadata executor_capability_discovery experimental_windows_sandbox
external_agent_memory_import external_migration fast_mode gateway_setup_wizard gcp_setup_wizard
guardian_approval guardian_conversation_history_tools guardian_denial_reconsideration
guardian_enhanced_node_repl_transcripts guardian_ext guardian_include_additional_context
guardian_native_multi_agent_history guardian_node_repl_transcript_images guardian_recorded_items
guardian_reuse_parent_compaction guardian_root_handoff_context guardian_trust_orchestrator_connectors
guardianv2 guardianv2.thread_context guardianv2_decisions_comparison guardianv3 hooks hosted_search_policy
image_detail_original image_generation image_generation_animation image_resize_notice in_app_browser
in_app_chat in_app_dictation in_app_local_automation in_app_updates in_app_voice incremental_exec_tools
incremental_tools incremental_tools_legacy incremental_tools_legacy_gcp instant_interrupt
interrupt_on_cancel item_ids js_repl_tools_only local_thread_store_compression
local_thread_store_shared_compression login_shell_package_path mcp_connection_sharing
mcp_lazy_stdio_startup mcp_oauth_refresh_coordination mcp_tool_list_changed model_catalog_in_context
multi_agent_mode multi_agent_v2_dynamic_tools multi_env_copy_file network_proxy nonfatal_clock_read_errors
omit_app_server_notification_media omit_skill_descriptions output_token_replay personality
plugin_discovery_prefetch plugin_hooks plugin_sharing plugins powershell_shell_version
prediction_preserve_parent_tools prefer_mxc prevent_idle_sleep psp realtime_conversation
reasoning_effort_override recommended_plugins remote_compaction_v2 remote_control remote_models
remote_plugin request_rule resize_all_images respect_system_proxy responses_websockets
responses_websockets_v2 retain_client_developer_messages retain_client_tool_outputs
runtime_agent_instances runtime_metrics search_tool secret_auth_storage send_async_message shell_snapshot
shell_snapshot_v2 shell_zsh_fork simplified_selection_hints skill_catalog_deltas
skill_env_var_dependency_prompt skill_mcp_dependency_install skill_search skip_host_skill_discovery sqlite
stable_environment_tools standalone_web_search steer step_model_switching subagent_default_context_limits
subagent_thread_environments suppress_model_change_announcements system_proxy_fallback
terminal_resize_reflow terminal_visualization_instructions tool_call_mcp_elicitation
tool_search_always_defer_mcp_tools tool_suggest transcript_v2 tui_app_server tui_extensions_statusline
tui_multi_backend tui_workspace ultrafast_mode unavailable_dummy_tools unbounded_connection_retries undo
unified_exec_tty unified_exec_zsh_fork unified_image_budget untrusted_as_tool_output use_agent_identity
use_legacy_landlock use_linux_sandbox_bwrap use_xaa wake_on_agent_messages web_search_cached web_search_request
windows_sandbox_service workspace_dependencies workspace_owner_usage_nudge worktrees write_stdin_approval
`;

/** 按 Codex 版本存的"已知不加工具"的特性名单。版本变了要重核（`run.ts --only V1 --full`）再加一项。 */
export const KNOWN_TOOLLESS_FEATURES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "0.169.0": Object.freeze(KNOWN_TOOLLESS_0_169_0.split(/\s+/).filter((s) => s !== "")),
  // Windows mxc + loopback Responses: fast_mode on/off, same 42 Dot tools,
  // no tools in the isolated answer. Keep the exact version and full fingerprint.
  "0.180.0-alpha.5.1": Object.freeze(["fast_mode"]),
});

/** 这个版本"已知不加工具"的特性；没核对过的版本是空名单。 */
export function knownToollessFeatures(version: string | null): readonly string[] {
  if (version === null) return [];
  return KNOWN_TOOLLESS_FEATURES[version] ?? [];
}

/**
 * 你开着的特性去掉 Dot 强制设置的，剩下不在"已知不加工具"名单里的（第 3.3 节，开线程前查）。
 * enabled 是 readDotConfigFacts 读出来的 enabledFeatures。
 */
export function unlistedEnabledFeatures(enabled: readonly string[], version: string | null): string[] {
  const known = new Set(knownToollessFeatures(version));
  return enabled.filter((f) => !Object.hasOwn(DOT_FEATURES_FORCED, f) && !known.has(f)).sort();
}

// ---------- 线程参数 ----------

type ConfigObject = { [key in string]?: JsonValue };

export interface DotThreadInput {
  /** 第 2.13 节的 work/。 */
  cwd: string;
  /** DotSession.systemPrompt 原文；一次性摘要是 SUMMARIZATION_SYSTEM_PROMPT。 */
  developerInstructions: string;
  model: string | null;
  effort: string | null;
  /** OpenDots 的 MCP 服务；null 不挂（一次性摘要的临时线程）。 */
  mcp: { url: string; token: string } | null;
  /** dotBrain.toolTimeoutSec。 */
  toolTimeoutSec: number;
  /** config/read 读出来的你的 MCP 服务名，每个都下发 enabled = false（第 3.5 节）。 */
  userMcpServers: readonly string[];
  /** 模型目录文件（第 3.3 节）；null 不下发。 */
  modelCatalogJson: string | null;
  /** 自动压缩阈值（第 3.2 节）；null 不下发，用 Codex 默认。 */
  autoCompactTokenLimit: number | null;
  /** 私有临时目录：命令里看到的 TMPDIR（Dot 没有 shell，留着是兜底）。 */
  tmpDir?: string | null;
}

/** Dot 线程的 `config`（第 3.2、3.3、3.5 节）。 */
export function buildDotThreadConfig(input: DotThreadInput): ConfigObject {
  const config: ConfigObject = {};
  if (input.effort) config.model_reasoning_effort = input.effort;
  // 和 Agent 一样（config.ts 的 buildThreadConfig）。
  config.shell_environment_policy = {
    inherit: "core",
    ignore_default_excludes: false,
    exclude: [...ENV_EXCLUDE],
    set: input.tmpDir ? { TMPDIR: input.tmpDir } : {},
  };
  // Codex 的 :root 表示所有文件系统根，兼容 Windows 的盘符和 UNC；"/" 在 Windows 上不是绝对路径。
  config.permissions = {
    [DOT_PERMISSION_PROFILE]: { extends: ":read-only", filesystem: { ":root": "deny" }, network: { enabled: false } },
  };
  config.default_permissions = DOT_PERMISSION_PROFILE;
  // 关掉 Codex 自己加的上下文（V7）。
  config.include_environment_context = false;
  config.include_apps_instructions = false;
  config.project_doc_max_bytes = 0;
  config.memories = { generate_memories: false, use_memories: false };
  config.skills = { include_instructions: false };
  // 关掉自带工具（V1）。
  config.features = { ...DOT_FEATURES_FORCED };
  config.web_search = "disabled";
  config.tools = { experimental_request_user_input: { enabled: false } };
  if (input.modelCatalogJson) config.model_catalog_json = input.modelCatalogJson;
  if (input.autoCompactTokenLimit !== null && input.autoCompactTokenLimit > 0) config.model_auto_compact_token_limit = input.autoCompactTokenLimit;
  const mcp: ConfigObject = {};
  for (const name of input.userMcpServers) mcp[name] = { enabled: false };
  if (input.mcp) {
    mcp[DOT_MCP_SERVER_NAME] = {
      url: input.mcp.url,
      http_headers: { Authorization: `Bearer ${input.mcp.token}` },
      default_tools_approval_mode: "approve",
      tool_timeout_sec: input.toolTimeoutSec,
      startup_timeout_sec: 20,
      omit_tools_from: ["code_mode", "deferred"],
    };
  }
  config.mcp_servers = mcp;
  return config;
}

type DotStartParams = Omit<ParamsOf<"thread/start">, "sessionStartSource" | "threadSource" | "serviceName">;

function commonDotParams(input: DotThreadInput): Omit<DotStartParams, "ephemeral"> {
  const params: Omit<DotStartParams, "ephemeral"> = {
    cwd: input.cwd,
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
    developerInstructions: input.developerInstructions === "" ? null : input.developerInstructions,
    config: buildDotThreadConfig(input),
  };
  if (input.model) params.model = input.model;
  return params;
}

/** Dot 线程的 thread/start（ephemeral: false，要留 rollout 给恢复）。 */
export function buildDotThreadStartParams(input: DotThreadInput): ParamsOf<"thread/start"> {
  return { ...commonDotParams(input), ephemeral: false };
}

/** 恢复：整套重发，带新凭据，excludeTurns（第 3.10 节）。 */
export function buildDotThreadResumeParams(input: DotThreadInput, nativeThreadId: string): ParamsOf<"thread/resume"> {
  return { threadId: nativeThreadId, ...commonDotParams(input), excludeTurns: true };
}

/**
 * 一次性摘要的临时线程（第 3.9 节）：ephemeral、不挂 OpenDots 的 MCP、你的 MCP 服务全关、工具全关（含模型目录）、
 * 只读权限配置、untrusted。developerInstructions 由调用方给（SUMMARIZATION_SYSTEM_PROMPT）。
 */
export function buildSummaryThreadParams(input: Omit<DotThreadInput, "mcp">): ParamsOf<"thread/start"> {
  return { ...commonDotParams({ ...input, mcp: null }), ephemeral: true };
}

/** 开线程后核对的沙箱（第 3.4 节第 1 项）。 */
export const DOT_SANDBOX_EXPECTATION: SandboxExpectation = Object.freeze({
  policyType: "readOnly",
  networkAccess: false,
  permissionProfile: DOT_PERMISSION_PROFILE,
  approvalPolicy: "untrusted",
  excludeSlashTmp: null,
});

/** Dot 的 app-server 和核对进程：配置读取及初始化前就关闭插件和内置 Apps，线程配置中也维持关闭。 */
export function dotAppServerArgs(platform: string, windowsSandbox: "mxc" | "elevated" | null): string[] {
  return [...appServerArgs(platform, windowsSandbox), "--disable", "plugins", "--disable", "apps"];
}

// ---------- config/read ----------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function numOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "bigint" && v > 0n) return Number(v);
  return null;
}

/** 按键排序的 JSON（指纹用，键的先后不影响结果）。 */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isRecord(v)) {
    const keys = Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  if (typeof v === "bigint") return v.toString();
  return JSON.stringify(v ?? null);
}

/** 生效配置里会影响工具的部分（指纹的输入）。 */
export function fingerprintInput(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["features", "tools", "profile", "model_provider", "model_catalog_json"]) out[k] = config[k] ?? null;
  for (const k of Object.keys(config).filter((k) => k.startsWith("include_"))) out[k] = config[k] ?? null;
  out.mcp_servers = isRecord(config.mcp_servers) ? Object.keys(config.mcp_servers).sort() : [];
  return out;
}

/** 配置指纹："sha256:<十六进制>"。 */
export function dotConfigFingerprint(config: Record<string, unknown>): string {
  return `sha256:${createHash("sha256").update(canonicalJson(fingerprintInput(config))).digest("hex")}`;
}

/** 特性开着：true，或者对象形式（带参数的特性）没写 enabled = false。 */
function featureEnabled(v: unknown): boolean {
  return v === true || (isRecord(v) && v.enabled !== false);
}

/** config/read 读出来的、Dot 要用的几样。 */
export interface DotConfigFacts {
  fingerprint: string;
  /** 生效配置里的模型（你的 config.toml 的 model）。 */
  model: string | null;
  /** 生效的模型提供方；null 表示没写，用内置的 openai。 */
  modelProvider: string | null;
  modelContextWindow: number | null;
  autoCompactTokenLimit: number | null;
  profile: string | null;
  /** 你配的 MCP 服务名（排序）。 */
  mcpServers: string[];
  /** 名单里平台保留的名字。 */
  reservedMcpServers: string[];
  /**
   * 你明确开着的特性：config.features 里开着、而且 origins 里有 `features.<名字>` 的（哪一层写的都算）。
   * Codex 自己默认开的不算：0.169.0 上它们都在已知名单里；没核对过的版本名单为空，只有你没开任何特性时才能用（第 3.3 节）。
   * 响应里没有 origins 时，按开着的全部算。
   */
  enabledFeatures: string[];
}

export function readDotConfigFacts(resp: { config: unknown; origins?: unknown }): DotConfigFacts {
  const config = isRecord(resp.config) ? resp.config : {};
  const origins = isRecord(resp.origins) ? resp.origins : null;
  const features = isRecord(config.features) ? config.features : {};
  const originKeys = origins ? Object.keys(origins) : [];
  const explicit = (name: string) => originKeys.some((k) => k === `features.${name}` || k.startsWith(`features.${name}.`));
  const enabledFeatures = Object.keys(features)
    .filter((f) => featureEnabled(features[f]) && (origins === null || explicit(f)))
    .sort();
  const mcpServers = isRecord(config.mcp_servers) ? Object.keys(config.mcp_servers).sort() : [];
  return {
    fingerprint: dotConfigFingerprint(config),
    model: strOrNull(config.model),
    modelProvider: strOrNull(config.model_provider),
    modelContextWindow: numOrNull(config.model_context_window),
    autoCompactTokenLimit: numOrNull(config.model_auto_compact_token_limit),
    profile: strOrNull(config.profile),
    mcpServers,
    reservedMcpServers: mcpServers.filter((n) => RESERVED_MCP_SERVER_NAMES.includes(n)),
    enabledFeatures,
  };
}

/** 开线程前查配置（第 3.3、3.5 节）：有问题返回给你看的原因，没问题返回 null。 */
export function dotConfigProblem(facts: DotConfigFacts, version: string | null): string | null {
  if (facts.reservedMcpServers.length > 0) {
    return `你在 Codex 的配置里有 MCP 服务 ${facts.reservedMcpServers.join("、")}，这是 OpenDots 保留的名字，Dot 不能跑在这个配置上，请改名`;
  }
  const unlisted = unlistedEnabledFeatures(facts.enabledFeatures, version);
  if (unlisted.length > 0) {
    const note = knownToollessFeatures(version).length === 0 ? `（Codex ${version ?? "这个版本"} 还没核对过哪些特性不加工具）` : "";
    return `你在 Codex 里开了 ${unlisted.join("、")}，Dot 不能跑在这个配置上${note}`;
  }
  return null;
}
