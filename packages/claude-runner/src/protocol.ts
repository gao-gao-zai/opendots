// SPDX-License-Identifier: MIT
// runner 和核心之间的协议（m4-spec 5.4、m5-spec 4.2）：标准输入输出上的 JSON-RPC 2.0，一行一条，协议版本 2。
// 一个 runner 只承载一个会话（Agent 或 Dot），所以请求里不带会话编号；oneshot.run 另起一个短命的 runner。
// 这个包是 MIT（m4-spec 5.1）：不引入任何 GPL 代码，包括 @opendots/contracts。所以这里只有普通的 TS 类型，
// 事件和输出增量的形状照 contracts 的 AgentEvent、OutputDelta 抄一份（改了那边要同步改这里）；
// 核心这边的 adapter-claude 用 zod 校验 runner 发来的每条消息。

/** 协议版本。runner 和核心不一致时，条目标为不可用，提示重新安装（m4-spec 5.10）。v2 加了 Dot 模式（m5-spec 4.2）。 */
export const RUNNER_PROTOCOL_VERSION = 2;

/** initialize 结果里的 features（m5-spec 4.2）。 */
export const RUNNER_FEATURES: readonly string[] = Object.freeze(["dot", "remote", "detached_answer"]);

/** runner 认 session.open、probe 里的 `remote`（服务器上的 Claude，m7-spec 8.2）。老 runner 没有这一项。 */
export const RUNNER_FEATURE_REMOTE = "remote";

// ---------- 方法名 ----------

/** 核心 → runner 的请求。 */
export const RUNNER_METHODS = {
  initialize: "initialize",
  probe: "probe",
  sessionOpen: "session.open",
  turnStart: "turn.start",
  turnSteer: "turn.steer",
  turnInterrupt: "turn.interrupt",
  requestRespond: "request.respond",
  sessionCompact: "session.compact",
  sessionClose: "session.close",
  // ---- v2（m5-spec 4.2），只给 Dot 模式 ----
  sessionAppend: "session.append",
  hookRespond: "hook.respond",
  sessionContextUsage: "session.contextUsage",
  oneshotRun: "oneshot.run",
  answerPrepare: "answer.prepare",
  answerRun: "answer.run",
} as const;
export type RunnerMethod = (typeof RUNNER_METHODS)[keyof typeof RUNNER_METHODS];

/** runner → 核心的通知。 */
export const RUNNER_NOTIFICATIONS = {
  event: "event",
  output: "output",
  log: "log",
  answerUsage: "answer.usage",
} as const;
export type RunnerNotification = (typeof RUNNER_NOTIFICATIONS)[keyof typeof RUNNER_NOTIFICATIONS];

// ---------- JSON-RPC 2.0 ----------

export type JsonRpcId = number | string;

export interface JsonRpcRequest<M extends string = string, P = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: M;
  params: P;
}

export interface JsonRpcNotification<M extends string = string, P = unknown> {
  jsonrpc: "2.0";
  method: M;
  params: P;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcResponse<R = unknown> =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: R }
  | { jsonrpc: "2.0"; id: JsonRpcId | null; error: JsonRpcErrorObject };

// ---------- 统一的档位、事件、输出（照 contracts 抄） ----------

/** 统一的四档（contracts AgentPreset，m4-spec 3.1）。 */
export type RunnerPreset = "read_only" | "ask" | "workspace_write" | "full_access";

/** contracts ItemType。 */
export type RunnerItemType =
  | "user_message"
  | "assistant_message"
  | "reasoning"
  | "command"
  | "file_change"
  | "approval_request"
  | "question"
  | "compaction"
  | "error"
  | "notice"
  | "tool_call";

/** contracts ItemStatus。 */
export type RunnerItemStatus = "in_progress" | "completed" | "failed" | "declined";

/** contracts TurnFailureKind。budget：代理因为花费上限拒绝了请求（m5-spec 4.11）。 */
export type RunnerTurnFailureKind = "usage_limit" | "context" | "other" | "budget";

/** contracts FileChange。 */
export interface RunnerFileChange {
  path: string;
  kind: "add" | "delete" | "update";
  added: number | null;
  removed: number | null;
}

/** contracts ItemTool。 */
export interface RunnerItemTool {
  server: string | null;
  name: string;
}

/** contracts DriverItem。 */
export interface RunnerDriverItem {
  /** OpenDots 的编号：`itm:claude:<agentId>:<原生编号>`。 */
  id: string;
  nativeId: string;
  type: RunnerItemType;
  status: RunnerItemStatus;
  text: string | null;
  command: string | null;
  cwd: string | null;
  exitCode: number | null;
  output: string | null;
  outputFile?: string | null;
  files: RunnerFileChange[] | null;
  requestId: string | null;
  tool?: RunnerItemTool | null;
}

/** contracts DriverRequest。 */
export interface RunnerDriverRequest {
  /** OpenDots 的编号：`req:claude:<agentId>:<代次>:<原生编号>`。 */
  id: string;
  kind: "agent_approval" | "agent_question";
  status: "pending" | "resolved" | "expired";
  nativeMethod: string;
  nativeParams: unknown;
  title: string;
  body: string;
  hasFullText: boolean;
  isBlocking: boolean;
  options: { id: string; label: string }[];
  itemNativeId: string | null;
  grantsNetwork: boolean;
  nativeReview?: { source: "native_codex" | "native_claude" | "platform"; decision: "allow_once" | "deny"; reason: string };
}

/** contracts AgentEvent（`event` 通知的参数）。 */
export type RunnerAgentEvent =
  | {
      type: "session.updated";
      status: "ready" | "exited";
      nativeThreadId: string | null;
      model: string | null;
      sandbox: unknown;
      sandboxMatches: boolean | null;
      message: string | null;
      /**
       * 服务器上的会话（`remote` 不为 null）：CLI 初始化时报的账号信息（initializationResult 的 account），核心据此判断花费怎么记
       * （m7-spec 8.2）。核心转给平台前去掉这一项，只留判断结果。本机的会话不给。
       */
      account?: RunnerAccountInfo | null;
    }
  | { type: "turn.updated"; turnId: string; status: "running"; nativeTurnId: string | null }
  | {
      type: "turn.terminal";
      turnId: string;
      nativeTurnId: string | null;
      status: "completed" | "interrupted" | "failed";
      failure: { kind: RunnerTurnFailureKind; message: string } | null;
    }
  | { type: "item.updated"; turnId: string | null; item: RunnerDriverItem }
  | { type: "request.updated"; turnId: string | null; request: RunnerDriverRequest }
  | {
      type: "usage.updated";
      contextTokens: number | null;
      isEstimate: boolean;
      totalTokens: number | null;
      window: number | null;
      /** 会话累计花费，取 result 的 total_cost_usd（m4-spec 5.8）。 */
      costUsd: number | null;
    }
  | { type: "account.updated"; usedPercent: number | null; resetsAt: string | null; reached: boolean; raw: unknown }
  | { type: "limit.reached"; resetsAt: string | null; message: string };

/** contracts OutputDelta（`output` 通知的参数）。 */
export interface RunnerOutputDelta {
  itemId: string;
  kind: "command_output" | "assistant_text" | "reasoning";
  chunk: string;
}

/** `log` 通知的参数。 */
export interface RunnerLog {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  data?: unknown;
}

/** contracts McpServerSpec。 */
export interface RunnerMcpServer {
  name: string;
  url: string;
  bearerToken: string;
}

/** contracts SteerResult。 */
export type RunnerSteerResult = "steered" | "no_active_turn" | "not_steerable";

/** contracts RequestResponse。 */
export type RunnerRequestResponse =
  | { kind: "decision"; optionId: string; reason?: string }
  | { kind: "answer"; text: string; answers?: Record<string, string> };

/** runner 回的 JSON-RPC 错误码（除了 JSON-RPC 自己的几个）。 */
export const RUNNER_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** 协议版本不一致（m4-spec 5.10）。 */
  protocolMismatch: -32001,
  /** SDK 入口文件不存在。 */
  sdkNotFound: -32002,
  /** SDK 加载失败。 */
  sdkLoadFailed: -32003,
  /** 还没 initialize，或者会话还没打开、已经关了。 */
  notReady: -32004,
  /** 回复的请求已经不在等待。 */
  requestNotLive: -32005,
  /** 回复的格式不对（选项不存在等），请求保持等待。 */
  invalidResponse: -32006,
  /** 打开会话失败。 */
  openFailed: -32007,
  // ---- v2（m5-spec 4.4、4.10） ----
  /** init 核对不过：多了工具，或者权限模式不是 dontAsk。runner 回完这个错就退出。 */
  dotToolsNotLocked: -32008,
  /** init 里 opendots_dot 没连上。runner 回完这个错就退出。 */
  mcpNotConnected: -32009,
  /** 恢复的会话找不到（会话记录不在或读不出来）。runner 不退出，可以再 session.open 一次。 */
  sessionNotFound: -32010,
  /** Dot 模式：已经有一轮在跑（或者正在压缩），不能开新一轮、不能追加、不能压缩（适配器据此回 rejected: turn_active）。 */
  turnActive: -32011,
  /** oneshot.run 的请求出错了；data 是 `{kind}`（RunnerTurnFailureKind，花费上限是 budget）。 */
  oneshotFailed: -32012,
} as const;

// ---------- 各方法的参数和结果 ----------

export interface InitializeParams {
  protocolVersion: number;
  /** SDK 的入口文件（数据目录里装的那份，m4-spec 5.2）。 */
  sdkPath: string;
  /** 条目指定的 `claude` 程序；null 用 SDK 自带的。 */
  executable: string | null;
}

export interface InitializeResult {
  protocolVersion: number;
  /** v2 起有：`["dot"]`（m5-spec 4.2）。v1 的 runner 没有这一项。 */
  features?: string[];
  runnerVersion: string;
  /** 读 SDK 的 package.json。 */
  sdkVersion: string | null;
  /** 跑 `<claude> --version`。 */
  cliVersion: string | null;
}

/**
 * 服务器上的 Claude（m7-spec 8.2）：runner 在服务器上由临时助手起，要继承的变量（`ANTHROPIC_*`、`CLAUDE_CODE_*`、代理、
 * 机器设置里的名字）由助手从服务器的登录环境填进 runner 自己的环境，值不经本机。runner 按这里的名字和前缀从自己的环境里
 * 挑出来并进 Claude 进程的环境（`env` 里同名的以挑出来的为准：NO_PROXY 是助手并好回环地址的那份）。
 * 有这一项时：不按认证方式去掉 `ANTHROPIC_*`，不填代理的地址和令牌；`configDir` 为 null 就不设 CLAUDE_CONFIG_DIR（claude 用 ~/.claude）；
 * `readUserSettings` 为真时 settingSources 是 ["user"]（读服务器上的 ~/.claude/settings.json）；自动记忆照订阅登录一样关掉（同一个配置目录大家共用）。
 */
export interface RunnerRemote {
  inheritEnv: { names: string[]; prefixes: string[] };
  readUserSettings: boolean;
}

/** CLI 报的账号信息（SDK 的 AccountInfo 里核心用得到的几项）。 */
export interface RunnerAccountInfo {
  apiKeySource: string | null;
  tokenSource: string | null;
  apiProvider: string | null;
  subscriptionType: string | null;
}

/** 走订阅（claude.ai 登录）的 tokenSource。 */
const SUBSCRIPTION_TOKEN_SOURCES: ReadonlySet<string> = new Set(["claude.ai", "CLAUDE_CODE_OAUTH_TOKEN"]);
const NONE = (v: string | null | undefined): boolean => v === null || v === undefined || v === "" || v === "none";

/**
 * 账号信息 → 认证方式（m7-spec 8.2，X10 待实测核对字段的取值）：
 * - 有 API 密钥来源（ANTHROPIC_API_KEY、apiKeyHelper、/login 管理的密钥）、令牌来源是 ANTHROPIC_AUTH_TOKEN / apiKeyHelper、
 *   或者接的是 Bedrock、Vertex 这类第三方：按 API 密钥算（花费按 SDK 报的美元记）；
 * - 否则令牌来源是 claude.ai 登录（或 CLAUDE_CODE_OAUTH_TOKEN）、或者报了订阅类型：按订阅算（不计费）；
 * - 都没有：不知道。
 * 两样都有时按 API 密钥算：多记总比漏记安全（花费上限，D-297）。
 */
export function classifyClaudeAccount(a: Partial<RunnerAccountInfo> | null | undefined): "api_key" | "subscription" | "unknown" {
  if (!a) return "unknown";
  if (!NONE(a.apiProvider) && a.apiProvider !== "firstParty") return "api_key";
  if (!NONE(a.apiKeySource)) return "api_key";
  if (!NONE(a.tokenSource) && !SUBSCRIPTION_TOKEN_SOURCES.has(a.tokenSource!)) return "api_key";
  if (!NONE(a.tokenSource) || !NONE(a.subscriptionType)) return "subscription";
  return "unknown";
}

export interface ProbeParams {
  /** 订阅登录时是条目的配置目录；API 密钥时为 null，runner 自己建一个临时目录，用完删掉。服务器上的（remote）为 null 时不设 CLAUDE_CONFIG_DIR。 */
  configDir: string | null;
  auth: "api_key" | "subscription";
  /** Claude 进程的基础环境变量（白名单，m4-spec 9.3）。API 密钥模式下 runner 另填一个假密钥和不可达的接口地址，检测不调模型。 */
  env: Record<string, string>;
  /** 服务器上的（m7-spec 8.2）：用服务器自己的登录和密钥，不填假密钥；认证方式按 CLI 报的账号信息判断。 */
  remote?: RunnerRemote | null;
}

export interface ProbeModel {
  id: string;
  displayName: string | null;
  efforts: string[];
}

/** 不调模型（m4-spec 5.4、12.3）：读 initializationResult、supportedModels、accountInfo。 */
export interface ProbeResult {
  models: ProbeModel[];
  /** accountInfo 的 apiKeySource、tokenSource（m4-spec 5.6）。 */
  apiKeySource: string | null;
  tokenSource: string | null;
  /** 按条目的认证方式判断是否已登录。 */
  authenticated: boolean;
  message: string | null;
  /** 服务器上的（remote）：账号信息的全部几项（花费怎么记，8.2）。本机的不给。 */
  account?: RunnerAccountInfo;
}

/**
 * 参数照 contracts 的 OpenSessionInput，档位和联网开关是统一的（m4-spec 5.4）。
 * `sessionId` 新开时由核心预先生成；`resume` 恢复时给。另加认证方式、配置目录、代理和客户端标识，
 * runner 据此拼 Claude 进程的环境变量（m4-spec 5.5）。
 */
export interface SessionOpenParams {
  /** v2：不给就是 agent（m5-spec 4.2）。Dot 模式的参数见 DotSessionOpenParams。 */
  role?: "agent";
  /** 使用 Claude Code 原生 auto；仍必须经过平台 PreToolUse 硬限制。 */
  nativeAutoReview?: boolean;
  agentId: string;
  generation: number;
  cwd: string;
  model: string | null;
  reasoningEffort: string | null;
  preset: RunnerPreset;
  network: boolean;
  /** Claude 进程的完整环境变量（从零拼，m4-spec 5.5、9.3）。 */
  env: Record<string, string>;
  denyRead: string[];
  tmpDir: string | null;
  /** 智能体自己的状态目录（Agent.stateDir，`<数据目录>/agents/<名字>/`）：在拒绝读取清单里，也照样能读。 */
  stateDir: string | null;
  developerInstructions: string;
  mcpServers: RunnerMcpServer[];
  sessionId: string | null;
  resume: { nativeThreadId: string } | null;
  /** 认证方式（m4-spec 5.6）。订阅登录时不设 ANTHROPIC_API_KEY、ANTHROPIC_BASE_URL。 */
  auth: "api_key" | "subscription";
  /**
   * CLAUDE_CONFIG_DIR：API 密钥时是 `<stateDir>/claude`，订阅登录时是条目的配置目录（m4-spec 5.3）。
   * 只有服务器上的（remote）可以为 null：不设，claude 用服务器上的 ~/.claude（m7-spec 8.2）。
   */
  configDir: string | null;
  /** 模型接口代理（m4-spec 9.2）；关了代理时为 null，真密钥已经在 env 里。 */
  modelApi: { baseUrl: string; token: string } | null;
  /** CLAUDE_AGENT_SDK_CLIENT_APP 的值，`opendots/<版本>`。 */
  clientApp: string;
  /** 服务器上的 Claude（m7-spec 8.2）；本机的为 null 或不给。 */
  remote?: RunnerRemote | null;
}

export interface SessionOpenResult {
  nativeThreadId: string;
  /** Dot 模式：开会话核对时 init 列出的工具（m5-spec 4.4），Agent 模式不给。 */
  tools?: string[];
}

export interface TurnStartParams {
  /** 核心的轮次编号，事件里的 turnId 用它。 */
  turnId: string;
  text: string;
  /** 推入的 user 消息的 uuid，也是 nativeTurnId（m4-spec 5.8）。 */
  uuid: string;
}

export interface TurnSteerParams {
  turnId: string;
  text: string;
  uuid: string;
}

export interface TurnInterruptParams {
  turnId: string;
}

export interface RequestRespondParams {
  requestId: string;
  response: RunnerRequestResponse;
}

export interface SessionCompactParams {
  instructions: string | null;
  /** Dot 模式：压缩后经 SessionStart 钩子补回的内容（m5-spec 4.8）；null 时改问核心（hook.requested）。 */
  reseed?: string | null;
}

export type EmptyParams = Record<string, never>;

/** 方法 → 参数、结果。 */
export interface RunnerMethodMap {
  initialize: { params: InitializeParams; result: InitializeResult };
  probe: { params: ProbeParams; result: ProbeResult };
  "session.open": { params: SessionOpenParams | DotSessionOpenParams; result: SessionOpenResult };
  "turn.start": { params: TurnStartParams; result: null };
  "turn.steer": { params: TurnSteerParams; result: RunnerSteerResult };
  "turn.interrupt": { params: TurnInterruptParams; result: null };
  "request.respond": { params: RequestRespondParams; result: null };
  "session.compact": { params: SessionCompactParams; result: null };
  "session.close": { params: EmptyParams; result: null };
  "session.append": { params: SessionAppendParams; result: null };
  "hook.respond": { params: HookRespondParams; result: null };
  "session.contextUsage": { params: EmptyParams; result: RunnerContextUsage };
  "oneshot.run": { params: OneshotRunParams; result: OneshotRunResult };
  "answer.prepare": { params: Omit<OneshotRunParams, "prompt">; result: { ready: true } };
  "answer.run": { params: { prompt: string }; result: OneshotRunResult };
}

/** 通知 → 参数。Agent 模式的 event 是 RunnerAgentEvent，Dot 模式的是 RunnerDotEvent。 */
export interface RunnerNotificationMap {
  event: RunnerAgentEvent | RunnerDotEvent;
  output: RunnerOutputDelta;
  log: RunnerLog;
  "answer.usage": RunnerAnswerUsage;
}

export type RunnerRequest = { [M in RunnerMethod]: JsonRpcRequest<M, RunnerMethodMap[M]["params"]> }[RunnerMethod];
export type RunnerNotificationMessage = {
  [N in RunnerNotification]: JsonRpcNotification<N, RunnerNotificationMap[N]>;
}[RunnerNotification];

// ---------- v2：Dot 模式（m5-spec 4.2～4.11） ----------

/** 注入给 Dot 的 MCP 服务名（contracts 的 DOT_MCP_SERVER_NAME，照抄）。 */
export const DOT_MCP_SERVER = "opendots_dot";

/** Dot 的工具在 CLI 里的全名前缀。 */
export const DOT_TOOL_PREFIX = `mcp__${DOT_MCP_SERVER}__`;

/** CLI 2.1.326 不设 canUseTool、不挂 MCP 时 init 列出的 22 个自带工具（m5-spec 4.3，V17 核对过）。 */
export const CLAUDE_BUILTIN_TOOLS_2_1_326: readonly string[] = Object.freeze([
  "Task",
  "Bash",
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "ToolSearch",
  "Skill",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "Monitor",
  "Workflow",
  "SendMessage",
  "ListAgents",
  "TaskStop",
  "EnterWorktree",
  "ExitWorktree",
  "ReportFindings",
]);

/** 压缩后补回的内容太长、或者核心 10 秒内没回答钩子时，钩子回的这一句（m5-spec 4.2、4.8）。 */
export const RESEED_FALLBACK_TEXT = "状态板和记忆索引随后送到";

/** Dot 模式 session.open 的 `dot`（m5-spec 4.2）。提示词原文都由核心传进来（m5-spec 4.1）。 */
export interface RunnerDotParams {
  /** 整段系统提示词（字符串，不用 claude_code 预设）。 */
  systemPrompt: string;
  /** 会话工具集里每个工具的全名 `mcp__opendots_dot__<名字>`。 */
  allowedTools: string[];
  /** CLI 自带的全部工具名（第二层保险）。runner 另外并上 CLAUDE_BUILTIN_TOOLS_2_1_326 和一直禁用的那些。 */
  disallowedTools: string[];
  /** 自动压缩时 PreCompact 钩子返回的 systemMessage（第一层兜底，m5-spec 4.8）。 */
  preserveInstructions: string;
  /** CLAUDE_CODE_PROMPT_CACHE_TTL，只能是小写的 1h 或 5m（V24）。 */
  cacheTtl: "1h" | "5m";
  /** 钩子能直接补回的上限（dotBrain.reseedMaxChars），超过的只回 RESEED_FALLBACK_TEXT。 */
  reseedMaxChars: number;
  /**
   * 开会话核对用的一条不发请求的消息（`shouldQuery: false`）的原文：CLI 只有推了消息才发 init，
   * 推这一条拿到 init、核对完，不调模型。它会留在记录里，并进下一条真正发请求的消息。
   */
  checkText: string;
  /** opendots_dot 的工具调用超时（毫秒，`mcpServers.opendots_dot.timeout`）；null 用 CLI 的默认。 */
  mcpTimeoutMs: number | null;
}

/**
 * Dot 模式的 session.open（m5-spec 4.2、4.3）。`preset`、`network`、`denyRead`、`developerInstructions`、`stateDir`
 * 必须为空（不给、null、空数组或空字符串），否则参数错误；`mcpServers` 只能有一个，名字是 opendots_dot。
 */
export interface DotSessionOpenParams {
  role: "dot";
  dotId: string;
  /** 大脑代数（DotSession.brainGeneration），只用在日志里。 */
  generation: number;
  /** Dot 的空工作目录 `<数据目录>/dots/<dotId>/claude/work/`。 */
  cwd: string;
  model: string | null;
  reasoningEffort: string | null;
  /** Claude 进程的环境变量白名单（从零拼，m5-spec 2.13）。 */
  env: Record<string, string>;
  tmpDir: string | null;
  mcpServers: RunnerMcpServer[];
  sessionId: string | null;
  resume: { nativeThreadId: string } | null;
  auth: "api_key" | "subscription";
  configDir: string;
  modelApi: { baseUrl: string; token: string } | null;
  clientApp: string;
  dot: RunnerDotParams;
  preset?: null;
  network?: null;
  denyRead?: string[];
  developerInstructions?: string | null;
  stateDir?: null;
}

export interface SessionAppendParams {
  uuid: string;
  text: string;
}

export interface HookRespondParams {
  hookRequestId: string;
  text: string;
}

/** session.contextUsage：`getContextUsage({detail: "summary"})`，不发请求（V23）。 */
export interface RunnerContextUsage {
  maxTokens: number;
  rawMaxTokens: number;
  autoCompactThreshold: number | null;
  isAutoCompactEnabled: boolean;
  /** CLI 本地估的当前占用（不是读数）。 */
  totalTokens: number | null;
}

/**
 * oneshot.run（m5-spec 4.2）：第二层兜底的一次性摘要，单独一个短命 runner。工具锁定和 Dot 模式一样，
 * 不挂 MCP、不写会话记录、只跑一次请求。
 */
export interface OneshotRunParams {
  model: string | null;
  effort: string | null;
  systemPrompt: string;
  prompt: string;
  auth: "api_key" | "subscription";
  configDir: string;
  modelApi: { baseUrl: string; token: string } | null;
  /** Dot 的空工作目录。 */
  cwd: string;
  env: Record<string, string>;
  tmpDir: string | null;
  clientApp: string;
  /** 核对 init 用的不发请求的那条消息（同 RunnerDotParams.checkText）。 */
  checkText: string;
  /** 同 RunnerDotParams.disallowedTools。 */
  disallowedTools: string[];
}

export interface RunnerTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface OneshotRunResult {
  text: string;
  usage: RunnerTokenUsage;
  costUsd: number | null;
}

/** 独立纯文本回答的累计用量；缺失数据不能当作零。 */
export interface RunnerAnswerUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  costUsd?: number | null;
}

/** Dot 模式的对话条目（m5-spec 2.9）：我们推的消息不出条目（核心按 delivered 记）。builtin_tool 说明自带工具没关干净。 */
export type RunnerDotItemKind = "assistant_text" | "reasoning" | "tool_call" | "tool_result" | "builtin_tool";

export interface RunnerDotItem {
  kind: RunnerDotItemKind;
  nativeId: string;
  text: string | null;
  /** tool_call、tool_result 是 Dot 工具的短名字（去掉 mcp__opendots_dot__）；builtin_tool 是 CLI 里的全名。 */
  tool: string | null;
  /** tool_call、builtin_tool 是参数；tool_result 是 `{isError, content}`。 */
  data: unknown;
}

/** Only rate_limit_info fields, mirrored by contracts/account-quota.ts (MIT runner has no GPL imports). */
export interface RunnerClaudeQuotaSample {
  status: "allowed" | "allowed_warning" | "rejected";
  utilization?: number;
  resetsAt?: number;
  rateLimitType?: string;
}

/** Dot 模式 `event` 通知的参数（m5-spec 4.2）。和 Agent 模式的事件分开，适配器另用一套 schema 校验。 */
export type RunnerDotEvent =
  | { type: "turn.started"; turnId: string; uuid: string }
  | {
      type: "turn.ended";
      turnId: string;
      status: "completed" | "interrupted" | "failed";
      failure: { kind: RunnerTurnFailureKind; message: string } | null;
      /** 这一轮的花费：result 的 total_cost_usd 和上一次的差（开会话核对那条消息的 result 作起点）；不知道为 null。 */
      costUsd: number | null;
    }
  /** 推进去的消息进了 CLI 的上下文：command_lifecycle 到 started，或者出现在 user_message_uuids 里（m5-spec 2.8）。 */
  | { type: "delivered"; uuid: string }
  | { type: "item"; turnId: string | null; item: RunnerDotItem }
  | {
      type: "usage.updated";
      /** assistant：一次采样结束（按 message.id）；compact_estimate：压缩后 CLI 估的；result：一段 CLI 轮次结束（只带窗口和花费）。 */
      source: "assistant" | "compact_estimate" | "result";
      contextTokens: number | null;
      inputTokens: number | null;
      outputTokens: number | null;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
      window: number | null;
      autoCompactThreshold: number | null;
      /** 这个 runner 里最近一次 result 的 total_cost_usd。 */
      costUsd: number | null;
    }
  | {
      type: "compaction";
      trigger: "manual" | "auto";
      ok: boolean;
      preTokens: number | null;
      postTokensEstimate: number | null;
      message: string | null;
    }
  /** 照 request.updated 的样子：核心用 hook.respond 回答，runner 最多等 10 秒（m5-spec 4.2）。 */
  | { type: "hook.requested"; hookRequestId: string; hook: "session_start_compact"; trigger: "manual" | "auto" }
  | { type: "account.updated"; usedPercent: number | null; resetsAt: string | null; raw: RunnerClaudeQuotaSample }
  | { type: "limit.reached"; resetsAt: string | null; message: string }
  /** CLI 自己在重试接口错误（system/api_retry，m5-spec 4.11）。 */
  | { type: "retrying"; attempt: number; maxRetries: number | null; delayMs: number | null; errorStatus: number | null }
  /** 会话中途的 init 核对不过（m5-spec 4.4）：这一轮已经按失败结束，runner 随后退出。 */
  | { type: "check.failed"; code: "dot_tools_not_locked" | "mcp_not_connected"; message: string; tools: string[] };
