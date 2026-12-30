// SPDX-License-Identifier: GPL-3.0-or-later
// Codex App Server 0.169.0 的协议类型（m1-spec 4.4）。
// 生成的类型在 gen/0.169.0/（`codex app-server generate-ts`，stable）。生成器只给参数类型，
// 方法到响应类型、服务端请求到回复类型的映射在这里手写。
// 只从 gen 的具体文件和 v2/index.ts 导入，不导入 gen 根目录的 index.ts：
// 它带一个 `export * as v2`，在别的包（nodenext）里会报错；gen/0.169.0/package.json 把生成文件标成
// CommonJS，这样别的包用 nodenext 解析不带扩展名的 import 也不出错。生成文件里全是类型，运行时会被擦除。
import type { ClientRequest } from "../gen/0.169.0/ClientRequest.ts";
import type { ServerNotification } from "../gen/0.169.0/ServerNotification.ts";
import type { ServerRequest } from "../gen/0.169.0/ServerRequest.ts";
import type { InitializeResponse } from "../gen/0.169.0/InitializeResponse.ts";
import type { RequestId } from "../gen/0.169.0/RequestId.ts";
import type { ExecCommandApprovalResponse } from "../gen/0.169.0/ExecCommandApprovalResponse.ts";
import type { ApplyPatchApprovalResponse } from "../gen/0.169.0/ApplyPatchApprovalResponse.ts";
import type { ReviewDecision } from "../gen/0.169.0/ReviewDecision.ts";
import type { FileChange as LegacyFileChange } from "../gen/0.169.0/FileChange.ts";
import type {
  ChatgptAuthTokensRefreshResponse,
  ConfigReadResponse,
  GetAccountResponse,
  GetAccountRateLimitsResponse,
  ListMcpServerStatusResponse,
  ThreadTurnsListResponse,
  CommandExecutionApprovalDecision,
  CommandExecutionRequestApprovalResponse,
  DynamicToolCallResponse,
  FileChangeApprovalDecision,
  FileChangeRequestApprovalResponse,
  McpServerElicitationRequestResponse,
  ModelListResponse,
  PermissionsRequestApprovalResponse,
  SandboxPolicy,
  ThreadCompactStartResponse,
  ThreadItem,
  ThreadResumeResponse,
  ThreadStartResponse,
  ThreadUnsubscribeResponse,
  ToolRequestUserInputResponse,
  TurnInterruptResponse,
  TurnStartResponse,
  TurnSteerResponse,
  UserInput,
  WindowsSandboxReadinessResponse,
  WindowsSandboxSetupStartResponse,
} from "../gen/0.169.0/v2/index.ts";

export type * from "../gen/0.169.0/v2/index.ts";
export type {
  ClientRequest,
  ServerNotification,
  ServerRequest,
  InitializeResponse,
  RequestId,
  ReviewDecision,
  LegacyFileChange,
  ExecCommandApprovalResponse,
  ApplyPatchApprovalResponse,
  CommandExecutionApprovalDecision,
  FileChangeApprovalDecision,
};

/** App Server 协议类型和回放样本的基线（D-142）。电脑任务的写入能力另见 config.ts 的验证矩阵。 */
export const TESTED_CODEX_VERSION = "0.169.0";

export type ClientMethod = ClientRequest["method"];
export type ParamsOf<M extends ClientMethod> = Extract<ClientRequest, { method: M }>["params"];

/** 方法 → 响应类型。只列适配器用到的方法；其余的响应类型为 unknown。 */
export interface ResponseMap {
  initialize: InitializeResponse;
  "model/list": ModelListResponse;
  "thread/start": ThreadStartResponse;
  "thread/resume": ThreadResumeResponse;
  "thread/unsubscribe": ThreadUnsubscribeResponse;
  "thread/compact/start": ThreadCompactStartResponse;
  "turn/start": TurnStartResponse;
  "turn/steer": TurnSteerResponse;
  "turn/interrupt": TurnInterruptResponse;
  "windowsSandbox/readiness": WindowsSandboxReadinessResponse;
  "windowsSandbox/setupStart": WindowsSandboxSetupStartResponse;
  // 里程碑 5 A 块（Dot 驱动、dotToolCheck）：
  "config/read": ConfigReadResponse;
  "mcpServerStatus/list": ListMcpServerStatusResponse;
  "thread/turns/list": ThreadTurnsListResponse;
  "account/read": GetAccountResponse;
  "account/rateLimits/read": GetAccountRateLimitsResponse;
}
export type ResultOf<M extends ClientMethod> = M extends keyof ResponseMap ? ResponseMap[M] : unknown;

export type NotificationMethod = ServerNotification["method"];
export type NotificationOf<M extends NotificationMethod> = Extract<ServerNotification, { method: M }>;
export type NotificationParams<M extends NotificationMethod> = NotificationOf<M>["params"];

export type ServerRequestMethod = ServerRequest["method"];
export type ServerRequestOf<M extends ServerRequestMethod> = Extract<ServerRequest, { method: M }>;

/** 服务端请求 → 回复类型（stable 的 10 种）。 */
export interface ServerResponseMap {
  "item/commandExecution/requestApproval": CommandExecutionRequestApprovalResponse;
  "item/fileChange/requestApproval": FileChangeRequestApprovalResponse;
  "item/tool/requestUserInput": ToolRequestUserInputResponse;
  "mcpServer/elicitation/request": McpServerElicitationRequestResponse;
  "item/permissions/requestApproval": PermissionsRequestApprovalResponse;
  "item/tool/call": DynamicToolCallResponse;
  "account/chatgptAuthTokens/refresh": ChatgptAuthTokensRefreshResponse;
  "attestation/generate": unknown;
  applyPatchApproval: ApplyPatchApprovalResponse;
  execCommandApproval: ExecCommandApprovalResponse;
}
// 编译期核对：映射表正好覆盖 stable 的全部服务端请求。
type _AllCovered = [ServerRequestMethod] extends [keyof ServerResponseMap]
  ? [keyof ServerResponseMap] extends [ServerRequestMethod]
    ? true
    : never
  : never;
export const SERVER_REQUESTS_COVERED: _AllCovered = true;

export type ThreadItemOf<T extends ThreadItem["type"]> = Extract<ThreadItem, { type: T }>;

/** 线程响应：生成的类型之外，实际报文还带 `activePermissionProfile`（实测 0.169.0）。 */
export type ThreadOpenResponse = (ThreadStartResponse | ThreadResumeResponse) & {
  activePermissionProfile?: { id: string; extends: string | null } | null;
  /** 0.171 起回报的隐含工作区根；它们也参与 workspaceWrite 的权限计算。 */
  runtimeWorkspaceRoots?: string[];
  thread: { environments?: { environmentId: string; cwd: string; runtimeWorkspaceRoots?: string[] }[] };
};

export type { SandboxPolicy, ThreadItem, UserInput };

/** 文字输入：文本变体必须带 snake_case 的 `text_elements`（spike 3.2 第 6 条）。 */
export function textInput(text: string): UserInput[] {
  return [{ type: "text", text, text_elements: [] }];
}

/** JSON-RPC 错误码。 */
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_INTERNAL_ERROR = -32603;
