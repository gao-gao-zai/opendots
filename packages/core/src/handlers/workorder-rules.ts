// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的规则（m2-spec 2.4、3.2）：状态机表、截止时间、引用链、转交的原始报告、正文的拼法。A 块的文件。
// 这里只放纯规则和读状态的小函数，处理函数在 workorder.ts。
import {
  WORK_ORDER_TERMINAL,
  type CommandRejected,
  type ForwardReportInput,
  type ForwardedReportRef,
  type Report,
  type WorkOrder,
  type WorkOrderOrigin,
  type WorkOrderRefs,
  type WorkOrderStatus,
} from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { clip, must, reject } from "./helpers.ts";

// ---------- 状态机（m2-spec 2.4） ----------

/** work_order_update 能写的状态；null 表示这次不改状态（只更新进度、引用等）。 */
export type UpdateTarget = "working" | "input_required" | "completed" | "partially_completed" | "failed" | "rejected" | null;

/** 交回结果的三个结束状态（M1）。 */
export const RESULT_STATUSES: readonly WorkOrderStatus[] = ["completed", "partially_completed", "failed"];

export function isTerminal(s: WorkOrderStatus): boolean {
  return WORK_ORDER_TERMINAL.includes(s);
}

export function isResultStatus(s: WorkOrderStatus | null): boolean {
  return s !== null && RESULT_STATUSES.includes(s);
}

export interface Problem {
  code: CommandRejected["code"];
  message: string;
}

export const MSG_ENDED = "任务单已经结束";
export const MSG_ACCEPT_FIRST = "先用 work_order_update 接受任务单（status=working），或者拒绝（status=rejected，写明 rejectReason）";
export const MSG_USER_ORDER_NO_REJECT = "用户交代的任务单不能拒绝：有不同意见，直接跟用户说";

/**
 * 办理方用 work_order.update 能不能从 from 转到 to（m2-spec 2.4 的表）。只看状态和来源，不看字段；身份另在处理函数里核对。
 *
 * | 从 | 能转到 |
 * | --- | --- |
 * | 结束状态 | 都不行（M1："结束后不能再改"） |
 * | `submitted` | `working`（接受）、`rejected`（拒绝，只对 origin=dot）；其余（含只改进度、不改状态）一律先接受 |
 * | `working`、`input_required` | 任何非结束状态和三个交回结果的状态；`rejected` 只对 origin=dot |
 */
export function updateTransitionProblem(origin: WorkOrderOrigin, from: WorkOrderStatus, to: UpdateTarget): Problem | null {
  if (isTerminal(from)) return { code: "invalid_state", message: MSG_ENDED };
  if (to === "rejected" && origin !== "dot") return { code: "bad_request", message: MSG_USER_ORDER_NO_REJECT };
  if (from === "submitted" && to !== "working" && to !== "rejected") return { code: "invalid_state", message: MSG_ACCEPT_FIRST };
  return null;
}

/** 取消（work_order.cancel）：任何没结束的状态都能取消；结束了的拒绝，结果照样保留（D-59 第 2 点）。 */
export function cancelTransitionProblem(from: WorkOrderStatus): Problem | null {
  return isTerminal(from) ? { code: "invalid_state", message: MSG_ENDED } : null;
}

// ---------- 截止时间（m2-spec 2.4） ----------

const DEADLINE_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * 解析截止时间：必须带时区（Z 或 ±HH:MM），日期和时间都要合法，必须在将来。统一存成 UTC 的 toISOString()：
 * 现有代码比时间用字符串比较，带 +08:00 的字符串一比就错 8 小时（m2-spec 2.4）。不满足的直接拒绝。
 */
export function parseDeadline(raw: string, now: string): string {
  const s = raw.trim();
  const m = DEADLINE_RE.exec(s);
  if (!m) {
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(s)) {
      reject("bad_request", `截止时间 ${clip(s, 60)} 没写时区：请带上时区，比如 2026-01-02T18:00:00+08:00 或者以 Z 结尾的 UTC 时间`);
    }
    reject("bad_request", `截止时间 ${clip(s, 60)} 解析不了：请写成带时区的 ISO 8601，比如 2026-01-02T18:00:00+08:00`);
  }
  const [y, mo, day, h, mi, sec] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number) as [number, number, number, number, number, number];
  const tz = m[7]!.toUpperCase();
  const tzOk = tz === "Z" || (() => {
    const t = /^[+-](\d{2}):?(\d{2})$/.exec(tz)!;
    return Number(t[1]) <= 23 && Number(t[2]) <= 59;
  })();
  const dateOk = mo >= 1 && mo <= 12 && day >= 1 && new Date(Date.UTC(y, mo - 1, day)).getUTCDate() === day;
  if (!tzOk || !dateOk || h > 23 || mi > 59 || sec > 59) reject("bad_request", `截止时间 ${clip(s, 60)} 不是合法的日期和时间`);
  const ms = Date.parse(s.replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(ms)) reject("bad_request", `截止时间 ${clip(s, 60)} 解析不了：请写成带时区的 ISO 8601，比如 2026-01-02T18:00:00+08:00`);
  if (ms <= Date.parse(now)) reject("bad_request", `截止时间 ${new Date(ms).toISOString()} 不在将来`);
  return new Date(ms).toISOString();
}

// ---------- 引用原单（m2-spec 2.4，D-59 第 3 点） ----------

/** 引用链最多几层：沿 basedOnWorkOrderId 往上数，超过就拒绝（3.5 的防来回）。 */
export const MAX_BASED_ON_DEPTH = 3;

/** 一张单在引用链上的层数：不引用原单的为 0，引用了的为原单加一。 */
export function basedOnDepth(d: Draft, wo: Pick<WorkOrder, "basedOnWorkOrderId">): number {
  let depth = 0;
  let cur: Pick<WorkOrder, "basedOnWorkOrderId"> | null = wo;
  // 原单必须先存在才能被引用，链上不会有环；这里再设个上限兜底。
  while (cur?.basedOnWorkOrderId && depth < 100) {
    depth += 1;
    cur = d.get("workOrders", cur.basedOnWorkOrderId);
  }
  return depth;
}

/** 返工、改派引用的原单：必须存在、已经结束，引用链不超过 3 层。返回原单。 */
export function checkBasedOn(d: Draft, basedOnWorkOrderId: string): WorkOrder {
  const orig = d.get("workOrders", basedOnWorkOrderId);
  if (!orig) reject("not_found", `原单 ${basedOnWorkOrderId} 不存在`);
  if (!isTerminal(orig.status)) {
    reject("invalid_state", `原单 ${orig.id} 还没结束（${orig.status}）：返工、改派要等原单结束，或者先用 work_order_cancel 取消它`);
  }
  if (basedOnDepth(d, orig) + 1 > MAX_BASED_ON_DEPTH) {
    reject("limit_exceeded", `同一件事已经返工三次（引用链超过 ${MAX_BASED_ON_DEPTH} 层），先用 ask_user 问用户`);
  }
  return orig;
}

// ---------- 转交的原始报告（m2-spec 3.2、3.5，D-60 第 2 条） ----------

export interface ResolvedReport {
  ref: ForwardedReportRef;
  report: Report;
  /** 汇报太长、全文另存成了文件（AgentTurn.reportFile）：存下的 report 已经被截过一次。 */
  fullTextSaved: boolean;
}

/**
 * 把要转交的报告解析成具体的轮次：turnId 省略时取这个 Agent 最近一份有汇报的轮次；那一轮没有汇报就拒绝。
 * agentProblem 返回拒绝理由（比如 Agent 不在这张单上），null 表示可以。同一份报告写了两次只算一份。
 */
export function resolveForwardReports(
  d: Draft,
  inputs: readonly ForwardReportInput[],
  agentProblem: (a: { id: string; dotId: string | null; workOrderId: string | null }) => string | null,
): ResolvedReport[] {
  const max = d.settings().dots.forwardedReportsMax;
  if (inputs.length > max) reject("limit_exceeded", `一次最多转交 ${max} 份原始报告`);
  const out: ResolvedReport[] = [];
  for (const x of inputs) {
    const a = must(d, "agents", x.agentId, "Agent");
    if (a.workOrderId && d.get("workOrders", a.workOrderId)?.managed) reject("forbidden", "受管报告不能转交给旧会话");
    const why = agentProblem(a);
    if (why) reject("forbidden", why);
    let turn;
    if (x.turnId) {
      turn = d.get("agentTurns", x.turnId);
      if (!turn || turn.agentId !== a.id) reject("not_found", `Agent ${a.id} 没有轮次 ${x.turnId}`);
      if (!turn.report) reject("bad_request", `Agent ${a.id} 的轮次 ${x.turnId} 没有汇报，没法转交`);
    } else {
      turn = d.find("agentTurns", { agentId: a.id }, { orderBy: "ordinal", desc: true }).find((t) => t.report !== null);
      if (!turn) reject("bad_request", `Agent ${a.id} 还没有交过汇报，没法转交`);
    }
    if (out.some((r) => r.ref.agentId === a.id && r.ref.turnId === turn.id)) continue;
    out.push({ ref: { agentId: a.id, turnId: turn.id }, report: turn.report!, fullTextSaved: turn.reportFile !== null });
  }
  return out;
}

/** 历次附过的报告按先后累计，重复的不再记一次。 */
export function appendForwarded(prev: readonly ForwardedReportRef[], add: readonly ForwardedReportRef[]): ForwardedReportRef[] {
  const out = [...prev];
  for (const r of add) if (!out.some((x) => x.agentId === r.agentId && x.turnId === r.turnId)) out.push(r);
  return out;
}

/**
 * 报告是从哪条路转交的（m2-spec 3.5）：任务单的更新（work_order_update 的 forwardReports），
 * 或者 dot_send 的消息（消息可能挂着一张任务单，也可能没挂）。决定投递的 attrs 和"怎么看全文"里 workOrderId 填什么。
 */
export type ForwardedVia = { kind: "work_order"; workOrderId: string } | { kind: "mail"; mailId: string; workOrderId: string | null };

/** 转交报告投递的 attrs：任务单的写 work_order；消息的写 mail，挂了单的再写 work_order。 */
export function forwardedViaAttrs(via: ForwardedVia): Record<string, string> {
  if (via.kind === "work_order") return { work_order: via.workOrderId };
  return { mail: via.mailId, ...(via.workOrderId ? { work_order: via.workOrderId } : {}) };
}

/**
 * "怎么看全文"那一句。总 Dot 的 work_order_read 里 workOrderId 是必填的，只带 forwardedReport 会先被参数校验挡回去，
 * 所以写明 workOrderId 填什么：任务单转交的填那张单；消息转交的填消息挂的任务单，没挂单的填空串
 * （server/src/dot/read-tools.ts 的 forwardedRead 都认，也认消息编号）。
 */
function fullTextHint(ref: ForwardedReportRef, via: ForwardedVia): string {
  const wo =
    via.kind === "work_order"
      ? `workOrderId 填这张任务单 "${via.workOrderId}"`
      : via.workOrderId
        ? `workOrderId 填这条消息挂的任务单 "${via.workOrderId}"`
        : `workOrderId 填空串 ""（这条消息没挂任务单）`;
  return `全文可用 work_order_read 查看：${wo}，forwardedReport 填 { agentId: "${ref.agentId}", turnId: "${ref.turnId}" }`;
}

/**
 * 转交报告的正文：和 M1 agent_report 投递的 formatReport 同样的几行（lifecycle.ts），
 * 超过 settings.dots.forwardedReportMaxChars 截断，写明用 work_order_read 看全文、workOrderId 填什么（m2-spec 3.5）。
 * 不直接调 formatReport：它超过 8000 字时写的是"用 agent_read 读取"，总 Dot 没有这个工具。
 * 汇报本来就太长、全文另存了的（fullTextSaved），存下的已经是截过的，同样写明怎么看全文。
 */
export function forwardedReportText(r: Report, ref: ForwardedReportRef, via: ForwardedVia, max: number, fullTextSaved = false): string {
  const lines = [`状态：${r.status}`, `做了什么：${r.summary}`];
  if (r.changes) lines.push(`改动：${r.changes}`);
  if (r.openIssues) lines.push(`遗留问题：${r.openIssues}`);
  if (r.decisionsNeeded) lines.push(`需要你决定：${r.decisionsNeeded}`);
  const text = lines.join("\n");
  const how = fullTextHint(ref, via);
  if (text.length <= max) return fullTextSaved ? `${text}\n…（这份汇报原文太长，上面是截短的版本。${how}）` : text;
  return `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字。${how}）`;
}

// ---------- 正文的拼法（m2-spec 3.5） ----------

const REF_LABELS: [keyof WorkOrderRefs, string][] = [
  ["branches", "分支"],
  ["commits", "提交"],
  ["paths", "文件路径"],
  ["agentIds", "Agent"],
];

export function refsLines(refs: WorkOrderRefs): string[] {
  const lines: string[] = [];
  for (const [k, label] of REF_LABELS) if (refs[k].length > 0) lines.push(`- ${label}：${refs[k].join("、")}`);
  return lines.length > 0 ? ["引用：", ...lines] : [];
}

export function decisionsLines(ds: readonly string[], head = "待对方拍板的问题："): string[] {
  return ds.length > 0 ? [head, ...ds.map((q, i) => `${i + 1}. ${q}`)] : [];
}

export function orderLabel(wo: Pick<WorkOrder, "id" | "title">): string {
  return `任务单「${clip(wo.title, 120)}」（${wo.id}）`;
}

/** 总 Dot 下单时投给专业 Dot 的正文：标题、描述、验收标准、截止时间、待决策问题、引用；引用原单时末尾加一句平台写的提示。 */
export function workOrderBody(wo: WorkOrder): string {
  const parts = [
    orderLabel(wo),
    `描述：\n${wo.description || "（没写）"}`,
    `验收标准：\n${wo.acceptanceCriteria ?? ""}`,
  ];
  if (wo.deadline) parts.push(`截止时间：${wo.deadline}（UTC）`);
  const ds = decisionsLines(wo.decisionsNeeded, "待你拍板的问题：");
  if (ds.length) parts.push(ds.join("\n"));
  const rs = refsLines(wo.refs);
  if (rs.length) parts.push(rs.join("\n"));
  if (wo.basedOnWorkOrderId) parts.push(`（平台：这张单引用了原单 ${wo.basedOnWorkOrderId}，原单可以用 work_order_read 查看。）`);
  return parts.join("\n\n");
}

const UPDATE_HEAD: Record<string, string> = {
  rejected: "拒绝了",
  input_required: "需要补充信息：",
  working: "受阻（不需要拍板）：",
};

/**
 * 拒绝、要求补充、受阻时投给总 Dot 的正文：理由、需要什么、受阻原因、待决策问题、引用。
 * decisions 只传这次更新写的：WorkOrder.decisionsNeeded 是"以最近一次写的为准"（m2-spec 2.2），
 * 专业 Dot 没重写时那里还是总 Dot 下单时问它的问题，不能当成"待你拍板"投回给总 Dot。
 */
export function updateBody(wo: WorkOrder, what: "rejected" | "input_required" | "blocked", decisions: readonly string[]): string {
  const head = what === "blocked" ? UPDATE_HEAD.working : UPDATE_HEAD[what];
  const parts = [`${orderLabel(wo)}${head}`];
  if (what === "rejected") parts.push(`理由：\n${wo.rejectReason ?? ""}`);
  if (what === "input_required") parts.push(`需要什么：\n${wo.inputRequired ?? ""}`);
  if (what === "blocked") parts.push(`受阻原因：\n${wo.blockedReason ?? ""}`);
  const ds = decisionsLines(decisions, "待你拍板的问题：");
  if (ds.length) parts.push(ds.join("\n"));
  const rs = refsLines(wo.refs);
  if (rs.length) parts.push(rs.join("\n"));
  return parts.join("\n\n");
}

const RESULT_LABEL: Record<string, string> = { completed: "完成", partially_completed: "部分完成", failed: "失败" };

/** 交回结果时投给总 Dot 的正文：结果、待决策问题（只取这次更新写的，见 updateBody）、引用。 */
export function resultBody(wo: WorkOrder, decisions: readonly string[]): string {
  const parts = [`${orderLabel(wo)}交回结果：${RESULT_LABEL[wo.status] ?? wo.status}`, `结果：\n${wo.result ?? ""}`];
  const ds = decisionsLines(decisions, "待你拍板的问题：");
  if (ds.length) parts.push(ds.join("\n"));
  const rs = refsLines(wo.refs);
  if (rs.length) parts.push(rs.join("\n"));
  return parts.join("\n\n");
}
