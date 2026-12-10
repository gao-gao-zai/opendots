// SPDX-License-Identifier: MIT
// Claude Agent SDK 的最小类型声明（m4-spec 5.1）。SDK 不进 package.json 和锁文件，运行时从数据目录动态 import，
// 这里只手写用到的部分，照 SDK 0.3.326 的 sdk.d.ts 核对过。消息的形状另参考 spike 录下的实际消息
// （test/fixtures/），`command_lifecycle` 这类类型声明里没有、实际会发的也写在这里。

export type SdkPermissionMode = "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";
export type SdkEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type SdkPermissionUpdateDestination = "userSettings" | "projectSettings" | "localSettings" | "session" | "cliArg";
export type SdkPermissionBehavior = "allow" | "deny" | "ask";

export interface SdkPermissionRuleValue {
  toolName: string;
  ruleContent?: string;
}

export type SdkPermissionUpdate =
  | {
      type: "addRules" | "replaceRules" | "removeRules";
      rules: SdkPermissionRuleValue[];
      behavior: SdkPermissionBehavior;
      destination: SdkPermissionUpdateDestination;
    }
  | { type: "setMode"; mode: SdkPermissionMode; destination: SdkPermissionUpdateDestination }
  | { type: "addDirectories" | "removeDirectories"; directories: string[]; destination: SdkPermissionUpdateDestination };

export type SdkPermissionResult =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: SdkPermissionUpdate[] }
  | { behavior: "deny"; message: string; interrupt?: boolean };

/** canUseTool 的第三个参数（声明里的字段加上实测有的 requestId）。 */
export interface SdkCanUseToolOptions {
  signal: AbortSignal;
  suggestions?: SdkPermissionUpdate[];
  blockedPath?: string;
  decisionReason?: string;
  title?: string;
  displayName?: string;
  description?: string;
  toolUseID?: string;
  requestId?: string;
  [key: string]: unknown;
}

export type SdkCanUseTool = (toolName: string, input: Record<string, unknown>, options: SdkCanUseToolOptions) => Promise<SdkPermissionResult>;

export interface SdkMcpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  alwaysLoad?: boolean;
  /** 每次工具调用的超时（毫秒，低于 1000 的不算）。 */
  timeout?: number;
}

/** SDK 的进程内 MCP 服务，不启动进程或监听端口。实例由 SDK 自己创建和连接。 */
export interface SdkMcpSdkServerConfig {
  type: "sdk";
  name: string;
  instance: { close(): Promise<void> };
  timeout?: number;
}

export interface SdkMcpToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/** SDK 旁边已安装的 Zod 的最小接口；不能将它打进 runner。 */
export interface SdkZodSchema {
  optional(): SdkZodSchema;
}

export interface SdkZod {
  string(): SdkZodSchema;
  number(): SdkZodSchema;
  boolean(): SdkZodSchema;
  unknown(): SdkZodSchema;
  enum(values: readonly [string, ...string[]]): SdkZodSchema;
}

export interface SdkMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, SdkZodSchema>;
  handler(input: Record<string, unknown>, extra: unknown): Promise<SdkMcpToolResult>;
}

export interface SdkMcpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

// ---------- 钩子（Dot 模式，m5-spec 4.8） ----------

export interface SdkPreCompactHookInput {
  hook_event_name: "PreCompact";
  trigger: "manual" | "auto";
  custom_instructions: string | null;
  [key: string]: unknown;
}

export interface SdkSessionStartHookInput {
  hook_event_name: "SessionStart";
  source: "startup" | "resume" | "clear" | "compact" | "fork";
  [key: string]: unknown;
}

export type SdkHookInput = SdkPreCompactHookInput | SdkSessionStartHookInput | { hook_event_name: string; [key: string]: unknown };

/** 用到的钩子返回值（SyncHookJSONOutput 的子集）。从不返回 decision: "block"。 */
export interface SdkHookOutput {
  systemMessage?: string;
  hookSpecificOutput?:
    | { hookEventName: "SessionStart"; additionalContext?: string }
    | { hookEventName: "PreToolUse"; permissionDecision?: "deny"; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> }
    | { hookEventName: "PermissionDenied"; retry?: false };
}

export type SdkHookCallback = (input: SdkHookInput, toolUseID: string | undefined, options: { signal: AbortSignal }) => Promise<SdkHookOutput>;

export interface SdkHookCallbackMatcher {
  matcher?: string;
  hooks: SdkHookCallback[];
  /** 秒。 */
  timeout?: number;
  /** SDK 默认 continue；权限硬边界必须 block，hook 失败或输出无效时阻止动作。 */
  onFailure?: "continue" | "block";
}

/** 用到的 query 参数。Dot 模式另用 tools、hooks、skills；oneshot.run 另用 persistSession、maxTurns（m5-spec 4.2、4.3）。 */
export interface SdkOptions {
  cwd: string;
  env: Record<string, string>;
  pathToClaudeCodeExecutable?: string;
  settingSources: "user"[];
  strictMcpConfig: boolean;
  includePartialMessages: boolean;
  model?: string;
  effort?: SdkEffortLevel;
  permissionMode: SdkPermissionMode;
  allowDangerouslySkipPermissions?: boolean;
  allowedTools: string[];
  disallowedTools: string[];
  /** oneshot.run 不挂 MCP，两项都不给。 */
  mcpServers?: Record<string, SdkMcpHttpServerConfig | SdkMcpSdkServerConfig>;
  mcpServersDelivery?: "argv" | "initialize";
  /** 内置名只作单跳重定向；仍须在 disallowedTools 中禁用对应内置实现。 */
  toolAliases?: Record<string, string>;
  /** Agent 用 claude_code 预设加开发者指令；Dot 用整段字符串（m5-spec 4.3）。 */
  systemPrompt: { type: "preset"; preset: "claude_code"; append?: string } | string;
  /** Dot 模式：`[]` 去掉全部自带工具（m5-spec 4.3）。 */
  tools?: string[];
  hooks?: { PreCompact?: SdkHookCallbackMatcher[]; SessionStart?: SdkHookCallbackMatcher[]; PreToolUse?: SdkHookCallbackMatcher[]; PermissionDenied?: SdkHookCallbackMatcher[] };
  skills?: string[];
  persistSession?: boolean;
  maxTurns?: number;
  additionalDirectories?: string[];
  sessionId?: string;
  resume?: string;
  canUseTool?: SdkCanUseTool;
  stderr?: (data: string) => void;
  /** flag 级别的设置（`--settings`）；订阅登录时用来关掉自动记忆（m4-spec 5.3）。 */
  settings?: { autoMemoryEnabled?: boolean };
}

/** 推给 query 的 user 消息（流式输入）。 */
export interface SdkUserMessageIn {
  type: "user";
  message: { role: "user"; content: string };
  parent_tool_use_id: null;
  uuid: string;
  session_id: string;
  priority?: "now" | "next" | "later";
  /**
   * 客户端拼的消息：CLI 不展开 `@路径`、不把开头的 `/` 当命令（m5-spec 4.5、V53）。只有 runner 自己推的 `/compact` 不带。
   * 声明里写作 `client_composed?: true`。
   */
  client_composed?: true;
  /** false：只写进记录、不开新的一轮，并进下一条发请求的消息（m5-spec 4.2、V21）。 */
  shouldQuery?: boolean;
}

export interface SdkModelInfo {
  value: string;
  displayName?: string;
  description?: string;
  supportedEffortLevels?: SdkEffortLevel[];
}

export interface SdkAccountInfo {
  email?: string;
  subscriptionType?: string;
  tokenSource?: string;
  apiKeySource?: string;
  apiProvider?: string;
}

export interface SdkInitializeResponse {
  models?: SdkModelInfo[];
  account?: SdkAccountInfo;
  claude_code_version?: string;
  /** 本次 initialize 的权限 hooks 确实注册到实际会话。 */
  hooks_applied?: boolean;
  /** CLI 明确支持 hook matcher 的 onFailure 策略。 */
  hook_on_failure_supported?: boolean;
  /** initialize 交付的外部 MCP 配置已应用；不含 sdkMcpServers，连接状态另行核对。 */
  mcp_servers_applied?: boolean;
  [key: string]: unknown;
}

export interface SdkInterruptResponse {
  still_queued?: string[];
}

/** getContextUsage({detail: "summary"}) 用到的字段（V23）。 */
export interface SdkContextUsage {
  totalTokens?: number;
  maxTokens: number;
  rawMaxTokens: number;
  autoCompactThreshold?: number;
  isAutoCompactEnabled: boolean;
  [key: string]: unknown;
}

export interface SdkQuery extends AsyncIterable<SdkMessage> {
  interrupt(): Promise<SdkInterruptResponse | undefined | void>;
  initializationResult(): Promise<SdkInitializeResponse>;
  supportedModels(): Promise<SdkModelInfo[]>;
  accountInfo(): Promise<SdkAccountInfo>;
  /** Dot 模式用（m5-spec 4.2）；只用 summary，full 会调计数接口。 */
  getContextUsage?(opts: { detail: "summary" }): Promise<SdkContextUsage>;
  close(): void;
}

export interface SdkModule {
  query(args: { prompt: AsyncIterable<SdkUserMessageIn>; options: SdkOptions }): SdkQuery;
  /** 仅原生 auto 的本地搜索需要；其他模式和 FakeSdk 不必实现。 */
  tool?(name: string, description: string, inputSchema: Record<string, SdkZodSchema>, handler: SdkMcpToolDefinition["handler"], extras?: { annotations?: SdkMcpToolAnnotations; alwaysLoad?: boolean }): SdkMcpToolDefinition;
  createSdkMcpServer?(options: { name: string; version?: string; instructions?: string; tools?: SdkMcpToolDefinition[]; alwaysLoad?: boolean; timeout?: number }): SdkMcpSdkServerConfig;
  /** runner 的动态加载器提供，解析位置固定在 sdkPath，绝不从 runner 的工作目录导入。 */
  loadZod?(): Promise<SdkZod>;
}

// ---------- 输出的消息 ----------

/** 所有消息共有的部分；具体种类按 type、subtype 再取字段。 */
export interface SdkMessage {
  type: string;
  subtype?: string;
  uuid?: string;
  session_id?: string;
  [key: string]: unknown;
}

export interface SdkUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

export interface SdkContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export interface SdkAssistantMessage extends SdkMessage {
  type: "assistant";
  parent_tool_use_id: string | null;
  message: { id: string; model?: string; content: SdkContentBlock[]; usage?: SdkUsage };
  /** 接口出错时 CLI 合成的 assistant 消息带这个（SDKAssistantMessageError）。 */
  error?: string;
  user_message_uuids?: string[];
}

export interface SdkUserMessageOut extends SdkMessage {
  type: "user";
  parent_tool_use_id: string | null;
  message: { role: "user"; content: string | SdkContentBlock[] };
  tool_use_result?: unknown;
  isSynthetic?: boolean;
  isReplay?: boolean;
}

export interface SdkModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  contextWindow?: number;
}

export interface SdkResultMessage extends SdkMessage {
  type: "result";
  subtype: string;
  is_error: boolean;
  num_turns?: number;
  result?: string;
  errors?: string[];
  total_cost_usd?: number;
  usage?: SdkUsage;
  modelUsage?: Record<string, SdkModelUsage>;
  terminal_reason?: string;
  api_error_status?: number | null;
  api_error_type?: string | null;
  user_message_uuids?: string[];
  permission_denials?: { tool_name: string; tool_use_id: string; tool_input: Record<string, unknown> }[];
}

export interface SdkStreamEvent extends SdkMessage {
  type: "stream_event";
  parent_tool_use_id: string | null;
  event: {
    type: string;
    index?: number;
    message?: { id: string; usage?: SdkUsage };
    content_block?: SdkContentBlock;
    delta?: { type: string; text?: string; thinking?: string; partial_json?: string };
    /** message_delta 带的用量（最终的 output_tokens）。 */
    usage?: SdkUsage;
  };
  user_message_uuids?: string[];
}

/** 声明里没有，实测每条推入的消息都有：queued → started → completed / cancelled。 */
export interface SdkCommandLifecycle extends SdkMessage {
  type: "command_lifecycle";
  command_uuid: string;
  state: "queued" | "started" | "completed" | "cancelled";
}

export interface SdkRateLimitInfo {
  status: "allowed" | "allowed_warning" | "rejected";
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
}

export interface SdkRateLimitEvent extends SdkMessage {
  type: "rate_limit_event";
  rate_limit_info: SdkRateLimitInfo;
}
