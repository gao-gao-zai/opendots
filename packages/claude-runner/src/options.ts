// SPDX-License-Identifier: MIT
// query 的固定参数（m4-spec 5.5）和档位对应（3.2）。纯函数，不碰 SDK、不读 process.env。
import { CLAUDE_BUILTIN_TOOLS_2_1_326, DOT_MCP_SERVER, DOT_TOOL_PREFIX } from "./protocol.ts";
import { LOCAL_SEARCH_MCP_SERVER, LOCAL_SEARCH_TOOLS, localSearchToolName } from "./local-search-mcp.ts";
import type { DotSessionOpenParams, OneshotRunParams, RunnerPreset, SessionOpenParams } from "./protocol.ts";
import type { SdkCanUseTool, SdkEffortLevel, SdkHookCallback, SdkHookCallbackMatcher, SdkMcpHttpServerConfig, SdkMcpSdkServerConfig, SdkMessage, SdkOptions, SdkPermissionMode } from "./sdk-types.ts";

/**
 * 一直禁用的工具（m4-spec 5.5，第 16 节第 17 题）：前十个会在一轮之外继续动作或离开工作区，
 * 后两个是计划模式用的。
 */
export const ALWAYS_DISALLOWED_TOOLS = [
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "Monitor",
  "Workflow",
  "SendMessage",
  "ListAgents",
  "EnterWorktree",
  "ExitWorktree",
  "EnterPlanMode",
  "ExitPlanMode",
] as const;

/** 只读档位另外禁用的写工具（m4-spec 3.2）。 */
export const READ_ONLY_DISALLOWED_TOOLS = ["Edit", "Write", "NotebookEdit"] as const;

/** 联网开关关着时禁用的网页工具（m4-spec 3.2）。 */
export const WEB_TOOLS = ["WebFetch", "WebSearch"] as const;

/** 平台注入的汇报工具在 CLI 里的名字。 */
export function reportToolName(server: string): string {
  return `mcp__${server}__submit_report`;
}

/** settingSources 为空，CLI 不读工作区的 CLAUDE.md，开发者指令里补这一句（m4-spec 5.5）。 */
export const CLAUDE_MD_HINT = "工作区里有 CLAUDE.md 的，开工前先读。";

/** 关掉对外流量（m4-spec 5.5）。 */
export const TRAFFIC_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_AUTOUPDATER: "1",
};

/**
 * 关掉后台任务。CLI 默认把子 Agent（Task 工具）放到后台跑，工具调用立刻返回，子 Agent 在这一轮结束后还在动，
 * 和轮次边界冲突（m4-spec 5.8、第 15 节第 9 条）。spec 5.5 的列表里没有它，实测见 test/fixtures/subagent.jsonl。
 */
export const NO_BACKGROUND_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" };

const EFFORTS: ReadonlySet<string> = new Set<SdkEffortLevel>(["low", "medium", "high", "xhigh", "max"]);

/** 档位 → 权限模式（m4-spec 3.2）。plan、dontAsk、auto 都不用。 */
export function permissionModeFor(preset: RunnerPreset): SdkPermissionMode {
  switch (preset) {
    case "read_only":
    case "ask":
      return "default";
    case "workspace_write":
      return "acceptEdits";
    case "full_access":
      return "bypassPermissions";
  }
}

export function disallowedToolsFor(preset: RunnerPreset, network: boolean): string[] {
  const out: string[] = [...ALWAYS_DISALLOWED_TOOLS];
  if (preset === "read_only") out.push(...READ_ONLY_DISALLOWED_TOOLS);
  if (!network) out.push(...WEB_TOOLS);
  return out;
}

/** Anthropic 的认证和接口地址变量：订阅登录时一个都不能有，不然 CLI 改用 API 密钥。 */
function isAnthropicAuthVar(name: string): boolean {
  return name.startsWith("ANTHROPIC_");
}

/** 拼 Claude 进程环境变量要的那几项（Agent、Dot、oneshot.run 共用）。 */
export type ClaudeEnvInput = Pick<SessionOpenParams, "env" | "auth" | "tmpDir" | "configDir" | "modelApi" | "clientApp"> & Pick<Partial<SessionOpenParams>, "remote">;

/** 服务器上的（m7-spec 8.2）不从 runner 自己的环境里挑的变量：配置目录只听核心的，IS_SANDBOX 只按档位给。 */
const NEVER_INHERITED: ReadonlySet<string> = new Set(["CLAUDE_CONFIG_DIR", "IS_SANDBOX"]);

/**
 * 服务器上的 Claude 要继承的变量（m7-spec 8.2）：按核心给的名字和前缀，从 runner 自己的环境（临时助手从服务器的登录环境填的）里挑。
 * 本机的会话（remote 为空）一个都不挑。纯函数：`own` 由调用方传入（runner 的 process.env）。
 */
export function inheritedEnv(remote: SessionOpenParams["remote"], own: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!remote) return out;
  const names = new Set(remote.inheritEnv.names);
  const prefixes = remote.inheritEnv.prefixes;
  for (const [k, v] of Object.entries(own)) {
    if (typeof v !== "string" || NEVER_INHERITED.has(k)) continue;
    if (names.has(k) || prefixes.some((p) => k.startsWith(p))) out[k] = v;
  }
  return out;
}

/**
 * Claude 进程的环境变量（m4-spec 5.5、9.3）：从核心给的白名单开始，只加 Claude 自己的变量。
 * 不读 runner 自己的 process.env，所以父进程的 ANTHROPIC_*、*_API_KEY 进不来。
 */
export function buildClaudeEnv(p: SessionOpenParams, isRoot: boolean, inherited: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env = claudeEnvBase(p, inherited);
  // 完全访问以 root 运行时 CLI 不设它就拒绝启动（claude 验证 4.2）；别的档位不设。
  if (p.preset === "full_access" && isRoot) env.IS_SANDBOX = "1";
  return env;
}

/**
 * buildClaudeEnv 去掉 IS_SANDBOX 的部分。服务器上的（remote）：并上 `inherited`（同名的以它为准），不按认证方式去掉 `ANTHROPIC_*`
 * （服务器用的是它自己的登录或密钥），不填代理；configDir 为 null 时不设 CLAUDE_CONFIG_DIR（m7-spec 8.2）。
 */
export function claudeEnvBase(p: ClaudeEnvInput, inherited: Readonly<Record<string, string>> = {}): Record<string, string> {
  const remote = !!p.remote;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.env)) {
    if (k === "IS_SANDBOX" || k === "CLAUDE_CONFIG_DIR") continue;
    if (!remote && p.auth === "subscription" && isAnthropicAuthVar(k)) continue;
    env[k] = v;
  }
  if (remote) {
    for (const [k, v] of Object.entries(inherited)) if (!NEVER_INHERITED.has(k)) env[k] = v;
  }
  if (p.tmpDir && !env.TMPDIR) env.TMPDIR = p.tmpDir;
  if (p.configDir !== null) env.CLAUDE_CONFIG_DIR = p.configDir;
  // 走代理时用代理的地址和令牌；关了代理时 modelApi 为 null，核心已经把真密钥（和上游地址）放进 env，原样保留。
  // 空值不覆盖已有的。
  if (!remote && p.auth === "api_key" && p.modelApi) {
    if (p.modelApi.token) env.ANTHROPIC_API_KEY = p.modelApi.token;
    if (p.modelApi.baseUrl) env.ANTHROPIC_BASE_URL = p.modelApi.baseUrl;
  }
  Object.assign(env, TRAFFIC_ENV, NO_BACKGROUND_ENV);
  env.CLAUDE_AGENT_SDK_CLIENT_APP = p.clientApp;
  return env;
}

/** 开发者指令后面补上 CLAUDE.md 的提示。 */
export function systemPromptAppend(developerInstructions: string): string {
  const base = developerInstructions.trim();
  return base ? `${base}\n\n${CLAUDE_MD_HINT}` : CLAUDE_MD_HINT;
}

export function mcpServersOf(p: Pick<SessionOpenParams, "mcpServers">): Record<string, SdkMcpHttpServerConfig> {
  const out: Record<string, SdkMcpHttpServerConfig> = {};
  for (const s of p.mcpServers) {
    out[s.name] = { type: "http", url: s.url, headers: { Authorization: `Bearer ${s.bearerToken}` }, alwaysLoad: true };
  }
  return out;
}

export interface QueryOptionsContext {
  /** 解析好的 `claude` 程序路径；null 时交给 SDK 自己找自带的。 */
  executablePath: string | null;
  isRoot: boolean;
  /** 服务器上的（remote）：从 runner 自己的环境里挑出来的变量（inheritedEnv）。 */
  inherited?: Readonly<Record<string, string>>;
  canUseTool: SdkCanUseTool;
  preToolUse?: SdkHookCallback;
  permissionDenied?: SdkHookCallback;
  localSearchServer?: SdkMcpSdkServerConfig;
  stderr?: (data: string) => void;
}

/** query 的全部参数。每次开会话（包括恢复）都整套重传（m4-spec 5.5、claude 验证 4.7）。 */
export function buildQueryOptions(p: SessionOpenParams, ctx: QueryOptionsContext): SdkOptions {
  if (p.nativeAutoReview && (!ctx.preToolUse || !ctx.permissionDenied)) throw new Error("原生 auto 缺少平台权限硬检查钩子");
  const preset = p.preset;
  const opts: SdkOptions = {
    cwd: p.cwd,
    env: buildClaudeEnv(p, ctx.isRoot, ctx.inherited ?? {}),
    // 服务器上的条目开了"读服务器上的用户设置"时读 ~/.claude/settings.json（m7-spec 8.2）；别的一律不读
    settingSources: p.remote?.readUserSettings ? ["user"] : [],
    strictMcpConfig: true,
    includePartialMessages: true,
    permissionMode: p.nativeAutoReview ? "auto" : permissionModeFor(preset),
    allowedTools: p.mcpServers.map((s) => reportToolName(s.name)),
    disallowedTools: disallowedToolsFor(preset, p.network),
    mcpServers: mcpServersOf(p),
    mcpServersDelivery: "initialize",
    systemPrompt: { type: "preset", preset: "claude_code", append: systemPromptAppend(p.developerInstructions) },
    canUseTool: ctx.canUseTool,
  };
  if (ctx.executablePath) opts.pathToClaudeCodeExecutable = ctx.executablePath;
  if (ctx.stderr) opts.stderr = ctx.stderr;
  if (preset === "full_access" && !p.nativeAutoReview) opts.allowDangerouslySkipPermissions = true;
  if (p.nativeAutoReview) {
    // SDK 默认在 hook 失败时继续执行；平台硬边界和拒绝后的禁止重试均须失败即阻止。
    opts.hooks = {
      PreToolUse: [{ hooks: [ctx.preToolUse!], timeout: 10, onFailure: "block" }],
      PermissionDenied: [{ hooks: [ctx.permissionDenied!], timeout: 10, onFailure: "block" }],
    };
    // 文件提及和 Skill 注入命令不经过 PreToolUse；关闭这些独立入口。
    opts.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = "1";
    opts.skills = [];
    opts.disallowedTools.push("Skill", "Task", "Agent");
    // 用户设置中的钩子能改写已核对的参数；auto 仅使用平台下发的配置。
    opts.settingSources = [];
    if (!p.network) {
      if (!ctx.localSearchServer) throw new Error("离线原生 auto 缺少平台受控搜索服务");
      if (p.mcpServers.some((server) => server.name === LOCAL_SEARCH_MCP_SERVER)) throw new Error("MCP 名称 opendots_local_search 由平台保留");
      opts.disallowedTools.push(...LOCAL_SEARCH_TOOLS);
      opts.toolAliases = Object.fromEntries(LOCAL_SEARCH_TOOLS.map((tool) => [tool, localSearchToolName(tool)]));
      opts.mcpServers![LOCAL_SEARCH_MCP_SERVER] = ctx.localSearchServer;
      // MCP 的 readOnlyHint 不等同于 CLI 的只读许可，auto 仍可能要求远端分类器。
      // 只预许可平台自己实现的三个只读工具；每次执行仍须经过 fail-closed hook、
      // 与参数/轮次绑定的一次性 permit，以及执行器的路径和禁读范围复核。
      opts.allowedTools.push(...LOCAL_SEARCH_TOOLS.map(localSearchToolName));
      opts.systemPrompt = { type: "preset", preset: "claude_code", append: `${systemPromptAppend(p.developerInstructions)}\n离线本地搜索使用 opendots_local_search 的 Grep、Glob、LS；搜索会跳过链接、junction、禁读和非本地挂载。` };
    }
  }
  if (p.tmpDir) opts.additionalDirectories = [p.tmpDir];
  if (p.model) opts.model = p.model;
  if (p.reasoningEffort && EFFORTS.has(p.reasoningEffort)) opts.effort = p.reasoningEffort as SdkEffortLevel;
  if (p.resume) opts.resume = p.resume.nativeThreadId;
  else if (p.sessionId) opts.sessionId = p.sessionId;
  // 订阅登录时同一个条目的 Agent 共用配置目录，也就共用自动记忆，关掉（m4-spec 5.3）。服务器上的也一样（大家共用服务器上的配置目录）。
  if (p.auth === "subscription" || p.remote) opts.settings = { autoMemoryEnabled: false };
  return opts;
}

// ---------- Dot 模式和 oneshot.run（m5-spec 4.2～4.4） ----------

/** Dot 模式另加的环境变量（m5-spec 4.3）：两个都要留（V17）。 */
export const DOT_ENV: Readonly<Record<string, string>> = {
  CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
  ENABLE_TOOL_SEARCH: "false",
};

/**
 * Dot 模式不传的环境变量（m5-spec 4.3）：关自动压缩、改阈值、空闲/睡眠/冷压缩的，IS_SANDBOX，
 * 以及会盖过 1 小时缓存的（V28）。核心的白名单本来就没有它们，这里再去一遍。
 * CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL（m5-spec 4.7 写明不设）、DISABLE_PROMPT_CACHING*（会关掉缓存）也一起去掉。
 */
export const DOT_FORBIDDEN_ENV: readonly string[] = Object.freeze([
  "DISABLE_AUTO_COMPACT",
  "DISABLE_COMPACT",
  "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_COLD_COMPACT",
  "IS_SANDBOX",
  "FORCE_PROMPT_CACHING_5M",
  "CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL",
  "CLAUDE_CODE_PROMPT_CACHE_TTL",
  "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL",
  "ENABLE_PROMPT_CACHING_1H",
]);
export const DOT_FORBIDDEN_ENV_PREFIXES: readonly string[] = Object.freeze(["CLAUDE_CODE_SLEEP_COMPACT", "CLAUDE_CODE_IDLE_", "DISABLE_PROMPT_CACHING"]);

export function isDotForbiddenEnv(name: string): boolean {
  return DOT_FORBIDDEN_ENV.includes(name) || DOT_FORBIDDEN_ENV_PREFIXES.some((p) => name.startsWith(p));
}

/** 缓存时长只认小写的 1h、5m（V24：别的写法悄悄退回 5 分钟）。 */
export function isCacheTtl(v: unknown): v is "1h" | "5m" {
  return v === "1h" || v === "5m";
}

/**
 * Dot 模式和 oneshot.run 的 Claude 进程环境变量：M4 的白名单加 DOT_ENV、缓存时长，去掉 DOT_FORBIDDEN_ENV。
 * 缓存时长不对时抛错（调用方按参数错误回）。
 */
export function buildDotEnv(p: ClaudeEnvInput, cacheTtl: "1h" | "5m"): Record<string, string> {
  if (!isCacheTtl(cacheTtl)) throw new Error(`缓存时长只能是 1h 或 5m：${String(cacheTtl)}`);
  const env = claudeEnvBase(p);
  for (const k of Object.keys(env)) if (isDotForbiddenEnv(k)) delete env[k];
  Object.assign(env, DOT_ENV);
  env.CLAUDE_CODE_PROMPT_CACHE_TTL = cacheTtl;
  return env;
}

/** disallowedTools：核心给的，并上 2.1.326 的 22 个自带工具和 D-273 的 12 个（去重，核心给的在前）。 */
export function dotDisallowedTools(given: readonly string[]): string[] {
  return [...new Set<string>([...given, ...CLAUDE_BUILTIN_TOOLS_2_1_326, ...ALWAYS_DISALLOWED_TOOLS])];
}

/** Dot 模式的工具全名：只认 `mcp__opendots_dot__<名字>`。 */
export function isDotToolName(name: string): boolean {
  return name.startsWith(DOT_TOOL_PREFIX) && name.length > DOT_TOOL_PREFIX.length;
}

export interface DotOptionsContext {
  executablePath: string | null;
  hooks: { PreCompact: SdkHookCallbackMatcher[]; SessionStart: SdkHookCallbackMatcher[] };
  stderr?: (data: string) => void;
}

/**
 * Dot 模式 query 的全部参数（m5-spec 4.3）。每次开会话（包括恢复）都整套重传。没有 canUseTool（CLI 就不提供 AskUserQuestion），
 * 没有 additionalDirectories（dontAsk 会放行工作目录里的只读，m5-spec 4.4）。
 */
export function buildDotQueryOptions(p: DotSessionOpenParams, ctx: DotOptionsContext): SdkOptions {
  const mcp = p.mcpServers[0]!;
  const server: SdkMcpHttpServerConfig = { type: "http", url: mcp.url, headers: { Authorization: `Bearer ${mcp.bearerToken}` }, alwaysLoad: true };
  if (typeof p.dot.mcpTimeoutMs === "number" && p.dot.mcpTimeoutMs >= 1000) server.timeout = p.dot.mcpTimeoutMs;
  const opts: SdkOptions = {
    cwd: p.cwd,
    env: buildDotEnv(p, p.dot.cacheTtl),
    settingSources: [],
    strictMcpConfig: true,
    includePartialMessages: true,
    tools: [],
    permissionMode: "dontAsk",
    allowedTools: [...p.dot.allowedTools],
    disallowedTools: dotDisallowedTools(p.dot.disallowedTools),
    mcpServers: { [DOT_MCP_SERVER]: server },
    mcpServersDelivery: "initialize",
    systemPrompt: p.dot.systemPrompt,
    hooks: ctx.hooks,
    settings: { autoMemoryEnabled: false },
    skills: [],
  };
  if (ctx.executablePath) opts.pathToClaudeCodeExecutable = ctx.executablePath;
  if (ctx.stderr) opts.stderr = ctx.stderr;
  if (p.model) opts.model = p.model;
  if (p.reasoningEffort && EFFORTS.has(p.reasoningEffort)) opts.effort = p.reasoningEffort as SdkEffortLevel;
  if (p.resume) opts.resume = p.resume.nativeThreadId;
  else if (p.sessionId) opts.sessionId = p.sessionId;
  return opts;
}

/**
 * oneshot.run 的 query 参数（m5-spec 4.2）：工具锁定和 Dot 模式一样，不挂 MCP、不写会话记录、只跑一次。
 */
export function buildOneshotOptions(p: OneshotRunParams, ctx: { executablePath: string | null; stderr?: (data: string) => void }): SdkOptions {
  const opts: SdkOptions = {
    cwd: p.cwd,
    env: buildDotEnv(p, "5m"),
    settingSources: [],
    strictMcpConfig: true,
    includePartialMessages: false,
    tools: [],
    permissionMode: "dontAsk",
    allowedTools: [],
    disallowedTools: dotDisallowedTools(p.disallowedTools),
    systemPrompt: p.systemPrompt,
    settings: { autoMemoryEnabled: false },
    skills: [],
    persistSession: false,
    maxTurns: 1,
  };
  if (ctx.executablePath) opts.pathToClaudeCodeExecutable = ctx.executablePath;
  if (ctx.stderr) opts.stderr = ctx.stderr;
  if (p.model) opts.model = p.model;
  if (p.effort && EFFORTS.has(p.effort)) opts.effort = p.effort as SdkEffortLevel;
  return opts;
}

export interface InitCheckFailure {
  code: "dot_tools_not_locked" | "mcp_not_connected";
  message: string;
  tools: string[];
}

/**
 * system/init 的核对（m5-spec 4.4，失败即关闭）：tools 必须是 allowed 的子集，permissionMode 必须是 dontAsk；
 * `mcpServer` 不为 null 时它在 mcp_servers 里必须是 connected。skills、slash_commands 不核对。
 * 字段缺了、形状不对一律算不过。
 */
export function checkDotInit(m: SdkMessage, allowed: ReadonlySet<string>, mcpServer: string | null): InitCheckFailure | null {
  const raw = m.tools;
  const tools = Array.isArray(raw) ? raw.filter((t): t is string => typeof t === "string") : null;
  if (tools === null || tools.length !== (raw as unknown[]).length) {
    return { code: "dot_tools_not_locked", message: "init 里没有工具清单，没法确认自带工具已经关掉", tools: tools ?? [] };
  }
  const extra = tools.filter((t) => !allowed.has(t));
  if (extra.length) return { code: "dot_tools_not_locked", message: `init 里有不该有的工具：${extra.join("、")}`, tools };
  if (m.permissionMode !== "dontAsk") {
    return { code: "dot_tools_not_locked", message: `权限模式是 ${String(m.permissionMode)}，不是 dontAsk`, tools };
  }
  if (mcpServer !== null) {
    const list = Array.isArray(m.mcp_servers) ? (m.mcp_servers as unknown[]) : [];
    const s = list.find((x): x is { name: string; status?: unknown } => typeof x === "object" && x !== null && (x as { name?: unknown }).name === mcpServer);
    if (!s || s.status !== "connected") {
      return { code: "mcp_not_connected", message: `MCP 服务 ${mcpServer} 没有连上（${s ? String(s.status) : "init 里没有它"}）`, tools };
    }
  }
  return null;
}
