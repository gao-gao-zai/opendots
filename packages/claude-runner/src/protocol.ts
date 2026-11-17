// SPDX-License-Identifier: MIT
// runner 和核心之间的协议（m4-spec 5.4）：标准输入输出上的 JSON-RPC 2.0，一行一条，协议版本 1。
// 一个 runner 只承载一个会话，所以请求里不带会话编号。
// 这个包是 MIT（m4-spec 5.1）：不引入任何 GPL 代码，包括 @opendots/contracts。所以这里只有普通的 TS 类型，
// 事件和输出增量的形状照 contracts 的 AgentEvent、OutputDelta 抄一份（改了那边要同步改这里）；
// 核心这边的 adapter-claude 用 zod 校验 runner 发来的每条消息。

/** 协议版本。runner 和核心不一致时，条目标为不可用，提示重新安装（m4-spec 5.10）。 */
export const RUNNER_PROTOCOL_VERSION = 1;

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
} as const;
export type RunnerMethod = (typeof RUNNER_METHODS)[keyof typeof RUNNER_METHODS];

/** runner → 核心的通知。 */
export const RUNNER_NOTIFICATIONS = {
  event: "event",
  output: "output",
  log: "log",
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

/** contracts TurnFailureKind。 */
export type RunnerTurnFailureKind = "usage_limit" | "context" | "other";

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
  | { kind: "decision"; optionId: string }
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
  runnerVersion: string;
  /** 读 SDK 的 package.json。 */
  sdkVersion: string | null;
  /** 跑 `<claude> --version`。 */
  cliVersion: string | null;
}

export interface ProbeParams {
  /** 订阅登录时是条目的配置目录；API 密钥时为 null，runner 自己建一个临时目录，用完删掉。 */
  configDir: string | null;
  auth: "api_key" | "subscription";
  /** Claude 进程的基础环境变量（白名单，m4-spec 9.3）。API 密钥模式下 runner 另填一个假密钥和不可达的接口地址，检测不调模型。 */
  env: Record<string, string>;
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
}

/**
 * 参数照 contracts 的 OpenSessionInput，档位和联网开关是统一的（m4-spec 5.4）。
 * `sessionId` 新开时由核心预先生成；`resume` 恢复时给。另加认证方式、配置目录、代理和客户端标识，
 * runner 据此拼 Claude 进程的环境变量（m4-spec 5.5）。
 */
export interface SessionOpenParams {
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
  /** CLAUDE_CONFIG_DIR：API 密钥时是 `<stateDir>/claude`，订阅登录时是条目的配置目录（m4-spec 5.3）。 */
  configDir: string;
  /** 模型接口代理（m4-spec 9.2）；关了代理时为 null，真密钥已经在 env 里。 */
  modelApi: { baseUrl: string; token: string } | null;
  /** CLAUDE_AGENT_SDK_CLIENT_APP 的值，`opendots/<版本>`。 */
  clientApp: string;
}

export interface SessionOpenResult {
  nativeThreadId: string;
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
}

export type EmptyParams = Record<string, never>;

/** 方法 → 参数、结果。 */
export interface RunnerMethodMap {
  initialize: { params: InitializeParams; result: InitializeResult };
  probe: { params: ProbeParams; result: ProbeResult };
  "session.open": { params: SessionOpenParams; result: SessionOpenResult };
  "turn.start": { params: TurnStartParams; result: null };
  "turn.steer": { params: TurnSteerParams; result: RunnerSteerResult };
  "turn.interrupt": { params: TurnInterruptParams; result: null };
  "request.respond": { params: RequestRespondParams; result: null };
  "session.compact": { params: SessionCompactParams; result: null };
  "session.close": { params: EmptyParams; result: null };
}

/** 通知 → 参数。 */
export interface RunnerNotificationMap {
  event: RunnerAgentEvent;
  output: RunnerOutputDelta;
  log: RunnerLog;
}

export type RunnerRequest = { [M in RunnerMethod]: JsonRpcRequest<M, RunnerMethodMap[M]["params"]> }[RunnerMethod];
export type RunnerNotificationMessage = {
  [N in RunnerNotification]: JsonRpcNotification<N, RunnerNotificationMap[N]>;
}[RunnerNotification];
