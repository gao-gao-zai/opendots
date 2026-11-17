// SPDX-License-Identifier: MIT
// query 的固定参数（m4-spec 5.5）和档位对应（3.2）。纯函数，不碰 SDK、不读 process.env。
import type { RunnerPreset, SessionOpenParams } from "./protocol.ts";
import type { SdkCanUseTool, SdkEffortLevel, SdkMcpHttpServerConfig, SdkOptions, SdkPermissionMode } from "./sdk-types.ts";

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

/**
 * Claude 进程的环境变量（m4-spec 5.5、9.3）：从核心给的白名单开始，只加 Claude 自己的变量。
 * 不读 runner 自己的 process.env，所以父进程的 ANTHROPIC_*、*_API_KEY 进不来。
 */
export function buildClaudeEnv(p: SessionOpenParams, isRoot: boolean): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.env)) {
    if (k === "IS_SANDBOX" || k === "CLAUDE_CONFIG_DIR") continue;
    if (p.auth === "subscription" && isAnthropicAuthVar(k)) continue;
    env[k] = v;
  }
  if (p.tmpDir && !env.TMPDIR) env.TMPDIR = p.tmpDir;
  env.CLAUDE_CONFIG_DIR = p.configDir;
  // 走代理时用代理的地址和令牌；关了代理时 modelApi 为 null，核心已经把真密钥（和上游地址）放进 env，原样保留。
  // 空值不覆盖已有的。
  if (p.auth === "api_key" && p.modelApi) {
    if (p.modelApi.token) env.ANTHROPIC_API_KEY = p.modelApi.token;
    if (p.modelApi.baseUrl) env.ANTHROPIC_BASE_URL = p.modelApi.baseUrl;
  }
  Object.assign(env, TRAFFIC_ENV, NO_BACKGROUND_ENV);
  env.CLAUDE_AGENT_SDK_CLIENT_APP = p.clientApp;
  // 完全访问以 root 运行时 CLI 不设它就拒绝启动（claude 验证 4.2）；别的档位不设。
  if (p.preset === "full_access" && isRoot) env.IS_SANDBOX = "1";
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
  canUseTool: SdkCanUseTool;
  stderr?: (data: string) => void;
}

/** query 的全部参数。每次开会话（包括恢复）都整套重传（m4-spec 5.5、claude 验证 4.7）。 */
export function buildQueryOptions(p: SessionOpenParams, ctx: QueryOptionsContext): SdkOptions {
  const preset = p.preset;
  const opts: SdkOptions = {
    cwd: p.cwd,
    env: buildClaudeEnv(p, ctx.isRoot),
    settingSources: [],
    strictMcpConfig: true,
    includePartialMessages: true,
    permissionMode: permissionModeFor(preset),
    allowedTools: p.mcpServers.map((s) => reportToolName(s.name)),
    disallowedTools: disallowedToolsFor(preset, p.network),
    mcpServers: mcpServersOf(p),
    mcpServersDelivery: "initialize",
    systemPrompt: { type: "preset", preset: "claude_code", append: systemPromptAppend(p.developerInstructions) },
    canUseTool: ctx.canUseTool,
  };
  if (ctx.executablePath) opts.pathToClaudeCodeExecutable = ctx.executablePath;
  if (ctx.stderr) opts.stderr = ctx.stderr;
  if (preset === "full_access") opts.allowDangerouslySkipPermissions = true;
  if (p.tmpDir) opts.additionalDirectories = [p.tmpDir];
  if (p.model) opts.model = p.model;
  if (p.reasoningEffort && EFFORTS.has(p.reasoningEffort)) opts.effort = p.reasoningEffort as SdkEffortLevel;
  if (p.resume) opts.resume = p.resume.nativeThreadId;
  else if (p.sessionId) opts.sessionId = p.sessionId;
  // 订阅登录时同一个条目的 Agent 共用配置目录，也就共用自动记忆，关掉（m4-spec 5.3）。
  if (p.auth === "subscription") opts.settings = { autoMemoryEnabled: false };
  return opts;
}
