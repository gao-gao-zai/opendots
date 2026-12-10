// SPDX-License-Identifier: GPL-3.0-or-later
// 服务端请求（m1-spec 4.4 的服务端请求表，D-142、D-155、D-159）：
// 审批和提问转成 DriverRequest 等回复，其余立即拒绝。回复的格式按请求种类区分。
import { ids, type AgentPreset, type DriverRequest, type RequestResponse } from "@opendots/contracts";
import type { InboundRequest } from "./jsonrpc.ts";
import {
  RPC_METHOD_NOT_FOUND,
  type ApplyPatchApprovalResponse,
  type CommandExecutionApprovalDecision,
  type CommandExecutionRequestApprovalResponse,
  type ExecCommandApprovalResponse,
  type FileChangeApprovalDecision,
  type FileChangeRequestApprovalResponse,
  type LegacyFileChange,
  type McpServerElicitationRequestResponse,
  type PermissionsRequestApprovalResponse,
  type ReviewDecision,
  type ServerRequestOf,
  type ToolRequestUserInputResponse,
} from "./protocol.ts";

type Option = DriverRequest["options"][number];
type FileEntry = { path: string; kind: string };

export interface RequestContext {
  agentId: string;
  generation: number;
  executionKind?: "workspace" | "host";
  preset?: AgentPreset;
  nativeAutoReview?: boolean;
  /** 这个原生条目已知的文件改动（审批文件改动时列出来）。 */
  filesOfItem(nativeItemId: string): FileEntry[] | null;
}

/** 回复的内容不合这个请求的格式（选项不存在、审批给了文字答案等）。 */
export class InvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidResponseError";
  }
}

export type RequestDisposition =
  | {
      action: "wait";
      request: DriverRequest;
      /** 请求属于哪个原生轮次；为空时算在当时活动的轮次上。 */
      nativeTurnId: string | null;
      /** 把回复转成 JSON-RPC 的 result。 */
      format(response: RequestResponse): unknown;
    }
  | {
      action: "reject";
      /** 有 error 时回 JSON-RPC 错误，否则回 result。 */
      error: { code: number; message: string } | null;
      result: unknown;
      /** 时间线上记一条说明；为空不记。 */
      notice: string | null;
      /** 使用提问协议发送的原生审批，也要记入拒绝审计。 */
      approval?: boolean;
      /** 写进日志（不认识的请求）。 */
      log: boolean;
    };

const COMMAND_OPTIONS: Option[] = [
  { id: "accept", label: "批准" },
  { id: "acceptForSession", label: "本会话内都批准" },
  { id: "decline", label: "拒绝" },
  { id: "cancel", label: "拒绝并中止这一轮" },
];

const LEGACY_OPTIONS: Option[] = [
  { id: "approved", label: "批准" },
  { id: "denied", label: "拒绝" },
  { id: "abort", label: "拒绝并中止这一轮" },
];

const PERMISSION_OPTIONS: Option[] = [
  { id: "grant", label: "授予（仅这一轮）" },
  { id: "decline", label: "拒绝" },
];

const MCP_OPTIONS: Option[] = [
  { id: "accept", label: "批准" },
  { id: "decline", label: "拒绝" },
  { id: "cancel", label: "取消" },
];

function lines(...parts: (string | null | undefined | false)[]): string {
  return parts.filter((p): p is string => typeof p === "string" && p !== "").join("\n");
}

function decisionOf(response: RequestResponse, options: Option[]): string {
  if (response.kind !== "decision") throw new InvalidResponseError("审批要选一个选项，不能用文字回答");
  if (!options.some((o) => o.id === response.optionId)) {
    throw new InvalidResponseError(`没有这个选项：${response.optionId}（可选：${options.map((o) => o.id).join("、")}）`);
  }
  return response.optionId;
}

function approval(
  ctx: RequestContext,
  req: InboundRequest,
  fields: Pick<DriverRequest, "title" | "body" | "options" | "itemNativeId"> & { grantsNetwork?: boolean },
): DriverRequest {
  return {
    id: ids.codexRequest(ctx.agentId, ctx.generation, req.id),
    kind: "agent_approval",
    status: "pending",
    nativeMethod: req.method,
    nativeParams: req.params,
    title: fields.title,
    body: fields.body,
    hasFullText: true,
    isBlocking: true,
    options: fields.options,
    itemNativeId: fields.itemNativeId,
    grantsNetwork: fields.grantsNetwork ?? false,
  };
}

function describeFiles(files: FileEntry[] | null): string | null {
  if (!files || files.length === 0) return null;
  return `文件：\n${files.map((f) => `  ${f.kind} ${f.path}`).join("\n")}`;
}

function legacyFiles(changes: { [path in string]?: LegacyFileChange }): FileEntry[] {
  return Object.entries(changes).flatMap(([path, c]) => (c ? [{ path, kind: c.type }] : []));
}

function denyExpansion(result: unknown): RequestDisposition {
  return {
    action: "reject", error: null, result, log: false,
    notice: "已拒绝原生权限扩张：不能在当前会话中放宽文件访问或沙箱边界。需要修改工作范围外的文件时，请新建完全访问 Agent，由平台协调主机写入。",
  };
}

function onCommandApproval(ctx: RequestContext, req: InboundRequest): RequestDisposition {
  const p = req.params as ServerRequestOf<"item/commandExecution/requestApproval">["params"];
  const net = p.networkApprovalContext ?? null;
  // 普通命令审批可解除沙箱，不能依据命令文本猜它会不会写文件。
  // managed-network 和 writeStdin 回调不改变文件沙箱，保留原来的审批路径。
  const pureNetwork = net !== null && (p.kind === "command" || p.kind === undefined);
  if (ctx.preset !== "full_access" && (p.proposedExecpolicyAmendment || (p.kind !== "writeStdin" && !pureNetwork))) return denyExpansion({ decision: "decline" });
  const title = p.kind === "writeStdin" ? "向命令的终端输入" : net ? "允许联网" : "运行命令";
  const body = lines(
    p.command ? `命令：${p.command}` : null,
    p.cwd ? `目录：${p.cwd}` : null,
    net ? `联网：${net.protocol}://${net.host}` : null,
    p.reason ? `原因：${p.reason}` : null,
  );
  const request = approval(ctx, req, {
    title,
    body: body || title,
    options: COMMAND_OPTIONS,
    itemNativeId: p.itemId,
    grantsNetwork: net !== null,
  });
  return {
    action: "wait",
    request,
    nativeTurnId: p.turnId,
    format(response): CommandExecutionRequestApprovalResponse {
      return { decision: decisionOf(response, COMMAND_OPTIONS) as CommandExecutionApprovalDecision };
    },
  };
}

function onFileChangeApproval(ctx: RequestContext, req: InboundRequest): RequestDisposition {
  const p = req.params as ServerRequestOf<"item/fileChange/requestApproval">["params"];
  if (ctx.preset !== "full_access") return denyExpansion({ decision: "decline" });
  const body = lines(
    describeFiles(ctx.filesOfItem(p.itemId)),
    p.grantRoot ? `申请写入目录：${p.grantRoot}` : null,
    p.reason ? `原因：${p.reason}` : null,
  );
  const request = approval(ctx, req, { title: "修改文件", body: body || "修改文件", options: COMMAND_OPTIONS, itemNativeId: p.itemId });
  return {
    action: "wait",
    request,
    nativeTurnId: p.turnId,
    format(response): FileChangeRequestApprovalResponse {
      return { decision: decisionOf(response, COMMAND_OPTIONS) as FileChangeApprovalDecision };
    },
  };
}

function onPermissionsApproval(ctx: RequestContext, req: InboundRequest): RequestDisposition {
  const p = req.params as ServerRequestOf<"item/permissions/requestApproval">["params"];
  const fs = p.permissions.fileSystem;
  if (ctx.preset !== "full_access" && fs && (ctx.executionKind === "host" || !!fs.write?.length || (fs.entries ?? []).some((e) => e.access !== "read" && e.access !== "deny"))) {
    return denyExpansion({ permissions: {}, scope: "turn" });
  }
  const grantsNetwork = p.permissions.network?.enabled === true;
  const fsLines: string[] = [];
  if (fs?.read?.length) fsLines.push(`读取：${fs.read.join("、")}`);
  if (fs?.write?.length) fsLines.push(`写入：${fs.write.join("、")}`);
  for (const e of fs?.entries ?? []) fsLines.push(`${JSON.stringify(e.access)}：${JSON.stringify(e.path)}`);
  const body = lines(
    grantsNetwork ? "联网（批准会让这个 Agent 联网）" : null,
    ...fsLines,
    `目录：${p.cwd}`,
    p.reason ? `原因：${p.reason}` : null,
  );
  const request = approval(ctx, req, {
    title: "申请额外权限",
    body,
    options: PERMISSION_OPTIONS,
    itemNativeId: p.itemId,
    grantsNetwork,
  });
  return {
    action: "wait",
    request,
    nativeTurnId: p.turnId,
    format(response): PermissionsRequestApprovalResponse {
      const d = decisionOf(response, PERMISSION_OPTIONS);
      if (d === "decline") return { permissions: {}, scope: "turn" };
      const granted: PermissionsRequestApprovalResponse["permissions"] = {};
      if (p.permissions.network) granted.network = p.permissions.network;
      if (p.permissions.fileSystem) granted.fileSystem = p.permissions.fileSystem;
      return { permissions: granted, scope: "turn" };
    },
  };
}

function legacyDecision(d: string, response: RequestResponse): ReviewDecision {
  if (d === "denied") return { denied: { rejection: (response.kind === "decision" && response.reason?.trim()) || "用户拒绝了这个操作" } };
  return d as ReviewDecision;
}

function onExecCommandApproval(ctx: RequestContext, req: InboundRequest): RequestDisposition {
  const p = req.params as ServerRequestOf<"execCommandApproval">["params"];
  if (ctx.preset !== "full_access") return denyExpansion({ decision: { denied: { rejection: "需要新建完全访问 Agent，不能在当前会话中扩大沙箱权限" } } });
  const body = lines(`命令：${p.command.join(" ")}`, `目录：${p.cwd}`, p.reason ? `原因：${p.reason}` : null);
  const request = approval(ctx, req, { title: "运行命令", body, options: LEGACY_OPTIONS, itemNativeId: p.callId });
  return {
    action: "wait",
    request,
    nativeTurnId: null,
    format(response): ExecCommandApprovalResponse {
      return { decision: legacyDecision(decisionOf(response, LEGACY_OPTIONS), response) };
    },
  };
}

function onApplyPatchApproval(ctx: RequestContext, req: InboundRequest): RequestDisposition {
  const p = req.params as ServerRequestOf<"applyPatchApproval">["params"];
  if (ctx.preset !== "full_access") return denyExpansion({ decision: { denied: { rejection: "需要新建完全访问 Agent，不能在当前会话中扩大沙箱权限" } } });
  const body = lines(
    describeFiles(legacyFiles(p.fileChanges)),
    p.grantRoot ? `申请写入目录：${p.grantRoot}` : null,
    p.reason ? `原因：${p.reason}` : null,
  );
  const request = approval(ctx, req, { title: "修改文件", body: body || "修改文件", options: LEGACY_OPTIONS, itemNativeId: p.callId });
  return {
    action: "wait",
    request,
    nativeTurnId: null,
    format(response): ApplyPatchApprovalResponse {
      return { decision: legacyDecision(decisionOf(response, LEGACY_OPTIONS), response) };
    },
  };
}

const MCP_APPROVAL_QUESTION_PREFIX = "mcp_tool_call_approval";

function isMcpApprovalQuestion(question: unknown): boolean {
  if (typeof question !== "object" || question === null) return false;
  const id = (question as { id?: unknown }).id;
  return typeof id === "string" && (id === MCP_APPROVAL_QUESTION_PREFIX || id.startsWith(`${MCP_APPROVAL_QUESTION_PREFIX}_`));
}

function onUserInput(ctx: RequestContext, req: InboundRequest): RequestDisposition {
  const p = req.params as ServerRequestOf<"item/tool/requestUserInput">["params"];
  const qs = p.questions;
  // Codex 0.169.0 关闭 tool_call_mcp_elicitation 时，MCP 人工审批走这个协议。
  // 只使用官方明确的 Cancel 答案；不认识的审批格式返回错误，不能变成普通提问。
  if (ctx.nativeAutoReview && (Array.isArray(qs) ? qs : [qs]).some(isMcpApprovalQuestion)) {
    const question = Array.isArray(qs) && qs.length === 1 ? qs[0] : undefined;
    const canCancel = question && typeof question.id === "string"
      && question.id.startsWith(`${MCP_APPROVAL_QUESTION_PREFIX}_`)
      && question.id.length > MCP_APPROVAL_QUESTION_PREFIX.length + 1
      && Array.isArray(question.options)
      && question.options.filter((o) => o?.label === "Cancel").length === 1;
    const reason = "Codex 将 MCP 工具审批回落为用户提问，未获得原生自动审核批准，已拒绝该操作。";
    const notice = canCancel ? reason : `${reason}审批格式缺少可确认的唯一 Cancel 答案，已返回错误关闭请求。`;
    const result: ToolRequestUserInputResponse | null = canCancel
      ? { answers: { [question.id]: { answers: ["Cancel"] } } }
      : null;
    return { action: "reject", result, error: canCancel ? null : { code: -32603, message: notice }, notice, approval: true, log: false };
  }
  const single = qs.length === 1 ? qs[0] : undefined;
  const options: Option[] = single?.options ? single.options.map((o, i) => ({ id: `opt:${i}`, label: o.label })) : [];
  const body = qs
    .map((q) => {
      const head = q.header ? `【${q.header}】` : "";
      const opts = q.options?.length ? `\n${q.options.map((o) => `- ${o.label}${o.description ? `：${o.description}` : ""}`).join("\n")}` : "";
      return `${head}${q.question}${opts}`;
    })
    .join("\n\n");
  const request: DriverRequest = {
    id: ids.codexRequest(ctx.agentId, ctx.generation, req.id),
    kind: "agent_question",
    status: "pending",
    nativeMethod: req.method,
    nativeParams: req.params,
    title: qs[0]?.header || "Agent 提问",
    body,
    // 每个问题都有文字，才能在回调失效后改用新消息回答（D-155）。
    hasFullText: qs.length > 0 && qs.every((q) => q.question.trim() !== ""),
    isBlocking: p.isBlocking,
    options,
    itemNativeId: p.itemId,
    grantsNetwork: false,
  };
  return {
    action: "wait",
    request,
    nativeTurnId: p.turnId,
    format(response): ToolRequestUserInputResponse {
      const answers: ToolRequestUserInputResponse["answers"] = {};
      if (response.kind === "decision") {
        const opt = options.find((o) => o.id === response.optionId);
        if (!single || !opt) throw new InvalidResponseError(`没有这个选项：${response.optionId}`);
        answers[single.id] = { answers: [opt.label] };
        return { answers };
      }
      // 几个问题的按 q0、q1… 编号分别回答（m4-spec 5.7），其次认原生编号，都没有用整段文字。
      qs.forEach((q, i) => {
        const a = response.answers?.[`q${i}`] ?? response.answers?.[q.id] ?? response.text;
        answers[q.id] = { answers: [a] };
      });
      return { answers };
    },
  };
}

function metaApprovalKind(meta: unknown): string | null {
  if (typeof meta !== "object" || meta === null) return null;
  const k = (meta as { codex_approval_kind?: unknown }).codex_approval_kind;
  return typeof k === "string" ? k : null;
}

function onElicitation(ctx: RequestContext, req: InboundRequest): RequestDisposition {
  const p = req.params as ServerRequestOf<"mcpServer/elicitation/request">["params"];
  if (metaApprovalKind(p._meta) !== "mcp_tool_call") {
    // 不是工具审批的交互请求一律拒绝（D-159）。
    const declined: McpServerElicitationRequestResponse = { action: "decline", content: null, _meta: null };
    return {
      action: "reject",
      error: null,
      result: declined,
      notice: `已拒绝 MCP 服务 ${p.serverName} 的交互请求（${p.mode}）：${p.message}`,
      log: false,
    };
  }
  const request = approval(ctx, req, {
    title: `MCP 工具调用：${p.serverName}`,
    body: p.message,
    options: MCP_OPTIONS,
    itemNativeId: null,
  });
  return {
    action: "wait",
    request,
    nativeTurnId: p.turnId,
    format(response): McpServerElicitationRequestResponse {
      const action = decisionOf(response, MCP_OPTIONS) as McpServerElicitationRequestResponse["action"];
      // 表单模式下批准要带内容；审批表单没有要填的字段，给空对象。
      const content = action === "accept" && p.mode !== "url" ? {} : null;
      return { action, content, _meta: null };
    },
  };
}

function rejectWith(message: string, notice: string | null, log = false): RequestDisposition {
  return { action: "reject", error: { code: RPC_METHOD_NOT_FOUND, message }, result: null, notice, log };
}

/** 按方法分派（stable 的 10 种，加上不认识的）。 */
export function classifyServerRequest(ctx: RequestContext, req: InboundRequest): RequestDisposition {
  switch (req.method) {
    case "item/commandExecution/requestApproval":
      return onCommandApproval(ctx, req);
    case "item/fileChange/requestApproval":
      return onFileChangeApproval(ctx, req);
    case "item/permissions/requestApproval":
      return onPermissionsApproval(ctx, req);
    case "execCommandApproval":
      return onExecCommandApproval(ctx, req);
    case "applyPatchApproval":
      return onApplyPatchApproval(ctx, req);
    case "item/tool/requestUserInput":
      return onUserInput(ctx, req);
    case "mcpServer/elicitation/request":
      return onElicitation(ctx, req);
    case "item/tool/call":
      return rejectWith("OpenDots 没有注册动态工具", "Codex 请求调用动态工具，OpenDots 没有注册，已返回错误");
    case "account/chatgptAuthTokens/refresh":
      return rejectWith(
        "OpenDots 不代管 Codex 的登录",
        "Codex 要求刷新登录令牌。OpenDots 不代管登录，请在终端里重新登录 Codex（codex login）",
      );
    case "attestation/generate":
      return rejectWith("OpenDots 不提供 attestation", null);
    default:
      return rejectWith(`method not found: ${req.method}`, `Codex 发来不认识的请求 ${req.method}，已返回错误`, true);
  }
}
