// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里一条请求怎么回复（m1-spec 2.3）：哪些按钮、要不要输入框。纯函数，便于测试。
// 里程碑 2 加 dot_proposal（总 Dot 建议新建 Dot，m2-spec 3.2）和 info_approval（联网信息搜集要你批准，4.2）。
import { sha256Hex, type InfoMode, type Request, type RequestKind } from "@opendots/contracts";

// Only filter the already visible collection; lookup codes grant no authority.
export const requestLookupCode = (id: string) => sha256Hex(JSON.stringify(id)).slice(0, 8).toUpperCase();

export function matchesRequestNumber(request: Pick<Request, "id">, query: string) {
  const key = query.trim();
  return !key || request.id === key || requestLookupCode(request.id) === key.toUpperCase();
}

export type OptionTone = "approve" | "reject" | "neutral";

export interface ResponseOption {
  id: string;
  label: string;
  tone: OptionTone;
}

export interface ResponseUi {
  /** 还能不能回复：只有 pending、且不是 not_resumable。 */
  canRespond: boolean;
  options: ResponseOption[];
  /** 有没有文字输入框。 */
  allowText: boolean;
  /** 只能用文字回答（没有选项的提问）。 */
  textOnly: boolean;
  textLabel: string;
}

const PLATFORM_DEFAULT = [
  { id: "approve", label: "批准" },
  { id: "reject", label: "拒绝" },
];

export function optionTone(id: string): OptionTone {
  const s = id.toLowerCase();
  if (/reject|declin|deny|cancel|abort|refuse/.test(s)) return "reject";
  if (/approv|accept|allow|^yes$|grant/.test(s)) return "approve";
  return "neutral";
}

function withTone(options: readonly { id: string; label: string }[]): ResponseOption[] {
  return options.map((o) => ({ id: o.id, label: o.label, tone: optionTone(o.id) }));
}

export function responseUi(r: Request): ResponseUi {
  const canRespond = r.status === "pending" && r.responseCapability !== "not_resumable";
  switch (r.kind) {
    case "agent_question":
    case "dot_question":
      return {
        canRespond,
        options: withTone(r.options),
        allowText: true,
        textOnly: r.options.length === 0,
        textLabel: "你的回答",
      };
    case "agent_approval":
      return {
        canRespond,
        options: withTone(r.options.length ? r.options : PLATFORM_DEFAULT),
        allowText: false,
        textOnly: false,
        textLabel: "",
      };
    case "workspace_request":
    case "spawn_approval":
    case "workflow_approval":
    case "command_config_approval":
      return {
        canRespond,
        options: withTone(r.options.length ? r.options : PLATFORM_DEFAULT),
        allowText: true,
        textOnly: false,
        // 命令批准是你自己在项目设置里提的，没有 Dot 可告诉：说明只记在这条请求上。
        textLabel: r.kind === "command_config_approval" ? "附一句说明（可选）" : "附一句说明（可选，会告诉 Dot）",
      };
    // "按建议创建"不是回复：它打开预填的新建 Dot 表单，提交的 dot.create 带 proposalRequestId（m2-spec 3.2）。
    // 这里只有"不建"，optionId 固定是 decline，理由以 source=user 投给总 Dot。
    case "builtin_suggestion":
      return { canRespond, options: [{ id: "dismiss", label: "忽略", tone: "reject" }], allowText: false, textOnly: false, textLabel: "" };
    case "dot_proposal":
      return {
        canRespond,
        options: [{ id: DOT_PROPOSAL_DECLINE, label: "不建", tone: "reject" }],
        allowText: true,
        textOnly: false,
        textLabel: "不建的理由（可选，会告诉总 Dot）",
      };
    // approve 转 queued；reject 转 stopped，理由以 source=user 投给发起的 Dot（m2-spec 4.2）。
    case "info_approval":
      return {
        canRespond,
        options: withTone(r.options.length ? r.options : INFO_APPROVAL_DEFAULT),
        allowText: true,
        textOnly: false,
        textLabel: "附一句说明（可选，不批时会告诉 Dot）",
      };
    // 里程碑 5（m5-spec 7.3）：Dot 申请定时任务。批准是打开预填的新建定时任务（schedule.create 带 fromRequestId，F 块），
    // 不是回复；这里只有"拒绝"，optionId 固定是 decline，理由以 source=user 投给 Dot。
    case "schedule_request":
      return {
        canRespond,
        options: [{ id: "decline", label: "拒绝", tone: "reject" }],
        allowText: true,
        textOnly: false,
        textLabel: "拒绝的理由（必填，会告诉 Dot）",
      };
  }
}

/** dot_proposal 的"不建"（m2-spec 8.1 的 request.respond）。 */
export const DOT_PROPOSAL_DECLINE = "decline";

const INFO_APPROVAL_DEFAULT = [
  { id: "approve", label: "批准" },
  { id: "reject", label: "不批" },
];

/**
 * 收件箱的排序：阻塞 Agent 的排最前；然后按种类——审批（Agent 在等）、派活批准、联网信息搜集（Dot 在等结果）、
 * 命令批准、工作区申请、提问，最后是总 Dot 的建新 Dot 建议（不急）；同类按时间先后。
 */
export const REQUEST_KIND_ORDER: Record<RequestKind, number> = {
  agent_approval: 0,
  spawn_approval: 1,
  workflow_approval: 2,
  info_approval: 3,
  command_config_approval: 4,
  workspace_request: 5,
  agent_question: 6,
  dot_question: 7,
  // 里程碑 5：定时任务的申请不急，排在后面，只比建新 Dot 的建议靠前。
  schedule_request: 8,
  builtin_suggestion: 9,
  dot_proposal: 10,
};

export function sortRequests(list: readonly Request[]): Request[] {
  return [...list].sort(
    (a, b) =>
      Number(b.isBlocking) - Number(a.isBlocking) ||
      REQUEST_KIND_ORDER[a.kind] - REQUEST_KIND_ORDER[b.kind] ||
      a.createdAt.localeCompare(b.createdAt),
  );
}

/** 请求附带的数据（派活批准、工作区申请、命令批准的参数），按对象读。 */
export function requestData(r: Request): Record<string, unknown> {
  const d = r.data;
  return typeof d === "object" && d !== null && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
}

export function dataString(d: Record<string, unknown>, key: string): string | null {
  const v = d[key];
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

function dataStrings(d: Record<string, unknown>, key: string): string[] {
  const v = d[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** dot_proposal 的内容（dot.propose 的 { name, charter, projectIds, reason }，m2-spec 3.2）。缺的用标题和正文顶上。 */
export interface DotProposal {
  name: string;
  charter: string;
  projectIds: string[];
  reason: string;
}

export function dotProposalOf(r: Request): DotProposal {
  const d = requestData(r);
  return {
    name: dataString(d, "name") ?? r.title,
    charter: dataString(d, "charter") ?? "",
    projectIds: dataStrings(d, "projectIds"),
    reason: dataString(d, "reason") ?? r.body,
  };
}

/**
 * info_approval 的内容（m2-spec 4.2；core 的 info.start 写的 data 是 { infoTaskId, mode, searchSources, mcpServers }，
 * 两个来源列表是发起时启用的来源名，问题全文在请求正文里）。哪个列表没带就是 null，页面用当前设置里启用的顶上。
 */
export interface InfoApproval {
  infoTaskId: string | null;
  question: string;
  mode: InfoMode | null;
  /** 搜索来源的名字。 */
  searchSources: string[] | null;
  /** MCP 服务的名字。 */
  mcpServers: string[] | null;
}

/** 名字列表：字符串照用，对象取 label/name/id；不是数组返回 null。 */
function nameList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v
    .map((x) => {
      if (typeof x === "string") return x;
      if (typeof x === "object" && x !== null) {
        const o = x as Record<string, unknown>;
        for (const k of ["label", "name", "id"]) if (typeof o[k] === "string") return o[k] as string;
      }
      return null;
    })
    .filter((x): x is string => !!x);
}

export function infoApprovalOf(r: Request): InfoApproval {
  const d = requestData(r);
  const mode = dataString(d, "mode");
  return {
    infoTaskId: dataString(d, "infoTaskId"),
    question: r.body || (dataString(d, "question") ?? ""),
    mode: mode === "web" || mode === "local" ? mode : null,
    searchSources: nameList(d.searchSources),
    mcpServers: nameList(d.mcpServers),
  };
}
