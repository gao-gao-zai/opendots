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
}

/** 用到的 query 参数。 */
export interface SdkOptions {
  cwd: string;
  env: Record<string, string>;
  pathToClaudeCodeExecutable?: string;
  settingSources: never[];
  strictMcpConfig: boolean;
  includePartialMessages: boolean;
  model?: string;
  effort?: SdkEffortLevel;
  permissionMode: SdkPermissionMode;
  allowDangerouslySkipPermissions?: boolean;
  allowedTools: string[];
  disallowedTools: string[];
  mcpServers: Record<string, SdkMcpHttpServerConfig>;
  mcpServersDelivery: "argv" | "initialize";
  systemPrompt: { type: "preset"; preset: "claude_code"; append?: string };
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
  [key: string]: unknown;
}

export interface SdkInterruptResponse {
  still_queued?: string[];
}

export interface SdkQuery extends AsyncIterable<SdkMessage> {
  interrupt(): Promise<SdkInterruptResponse | undefined | void>;
  initializationResult(): Promise<SdkInitializeResponse>;
  supportedModels(): Promise<SdkModelInfo[]>;
  accountInfo(): Promise<SdkAccountInfo>;
  close(): void;
}

export interface SdkModule {
  query(args: { prompt: AsyncIterable<SdkUserMessageIn>; options: SdkOptions }): SdkQuery;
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
}

export interface SdkStreamEvent extends SdkMessage {
  type: "stream_event";
  parent_tool_use_id: string | null;
  event: {
    type: string;
    index?: number;
    message?: { id: string };
    content_block?: SdkContentBlock;
    delta?: { type: string; text?: string; thinking?: string; partial_json?: string };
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
