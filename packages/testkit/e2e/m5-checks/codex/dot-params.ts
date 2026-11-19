// SPDX-License-Identifier: GPL-3.0-or-later
// 0 核对里 Dot 线程的参数（m5-spec 3.2、3.3 的写法），给核对脚本用。产品代码里的 buildDotThreadParams 由 A 块写，
// 这里只是照 spec 拼一份，核对哪些键生效；结论回写 spec 之后，A 块照结论写。
export const DOT_MCP_NAME = "opendots_dot";

/** m5-spec 3.3 v0.2 列的关闭清单（features.<名字> = false）。 */
export const SPEC_FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "js_repl",
  "code_mode",
  "code_mode_only",
  "view_image",
  "apply_patch_freeform",
  "web_search_request",
  "multi_agent",
  "multi_agent_v2",
  "request_permissions_tool",
  "tool_search",
  "memories",
  "default_mode_request_user_input",
] as const;

export interface DotParamsInput {
  cwd: string;
  /** null：不挂 OpenDots 的 MCP（一次性摘要的临时线程）。 */
  mcpUrl: string | null;
  credential?: string;
  /** "header"：http_headers 带 Authorization（spec 原写法）；"env"：bearer_token_env_var（V49 的退路）。 */
  mcpAuth?: "header" | "env";
  developerInstructions?: string;
  model?: string;
  features?: Record<string, boolean>;
  tools?: Record<string, unknown>;
  /** 权限配置里拒绝读取的路径。 */
  deny?: string[];
  /** 不下发权限配置（看默认）。 */
  noPermissions?: boolean;
  /** 关掉 Codex 自己加的上下文（spec 3.2）；默认 true。 */
  quietContext?: boolean;
  /** 其他直接并进 config 的键。 */
  extraConfig?: Record<string, unknown>;
  toolTimeoutSec?: number;
  approvalPolicy?: unknown;
  ephemeral?: boolean;
}

export function dotConfig(i: DotParamsInput): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (i.quietContext !== false) {
    config.include_environment_context = false;
    config.include_apps_instructions = false;
    config.project_doc_max_bytes = 0;
    config.memories = { generate_memories: false, use_memories: false };
  }
  if (i.features) config.features = { ...i.features };
  if (i.tools) config.tools = { ...i.tools };
  if (i.mcpUrl) {
    const server: Record<string, unknown> = {
      url: i.mcpUrl,
      default_tools_approval_mode: "approve",
      tool_timeout_sec: i.toolTimeoutSec ?? 120,
      startup_timeout_sec: 20,
      omit_tools_from: ["code_mode", "deferred"],
    };
    if (i.credential) {
      if (i.mcpAuth === "env") server.bearer_token_env_var = "OPENDOTS_DOT_MCP_TOKEN";
      else server.http_headers = { Authorization: `Bearer ${i.credential}` };
    }
    config.mcp_servers = { [DOT_MCP_NAME]: server };
  }
  if (!i.noPermissions) {
    const filesystem: Record<string, string> = {};
    for (const p of i.deny ?? []) filesystem[p] = "deny";
    config.permissions = { opendots_dot: { extends: ":read-only", filesystem, network: { enabled: false } } };
    config.default_permissions = "opendots_dot";
  }
  Object.assign(config, i.extraConfig ?? {});
  return config;
}

export function dotThreadParams(i: DotParamsInput): Record<string, unknown> {
  const p: Record<string, unknown> = {
    cwd: i.cwd,
    approvalPolicy: i.approvalPolicy ?? "never",
    approvalsReviewer: "user",
    developerInstructions: i.developerInstructions ?? "You are an OpenDots Dot. Only use the opendots_dot tools.",
    config: dotConfig(i),
  };
  if (i.model) p.model = i.model;
  if (i.ephemeral !== undefined) p.ephemeral = i.ephemeral;
  return p;
}
