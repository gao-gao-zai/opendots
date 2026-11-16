// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集任务（m2-spec 第 4 节、2.4"信息搜集任务"）：登记、审批、调度、停止、用量、结果、任务单结束时停下、重启对账。
// 运行器本身（搜索、抓取、读文件、模型循环）在 server/src/info/，这里只管状态机和投递。
import {
  INFO_TASK_TERMINAL,
  WORK_ORDER_TERMINAL,
  emptyInfoUsage,
  type Dot,
  type InfoFailure,
  type InfoMode,
  type InfoResult,
  type InfoTask,
  type InfoTaskStatus,
  type InfoUsage,
  type Request,
  type Settings,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { escapeEnvelope } from "../envelope.ts";
import type { StateView } from "../state.ts";
import { callerDot, clip, deliver, must, newRequest, reject, roleOf } from "./helpers.ts";
import type { ResultCtx } from "./results.ts";

type H = Pick<HandlerMap, "info.start" | "info.usage" | "info.stop">;

/** 还没结束的状态："排着和在跑的"（4.2 的 maxQueuedPerDot、去重、任务单结束时停下都按它算）。 */
const INFO_ACTIVE: readonly InfoTaskStatus[] = ["awaiting_approval", "queued", "running"];

/** local 模式问题的字数上限（4.2）。web 模式用 settings.info.webQuestionMaxChars。 */
export const LOCAL_QUESTION_MAX_CHARS = 8000;
/** paths 最多几条、每条多长（自定，免得一条命令把巨大的数组写进事件）。 */
const MAX_SCOPE_PATHS = 50;
const MAX_SCOPE_PATH_CHARS = 1000;
/** 外部返回的错误文字截到多少字（4.5）。 */
const EXTERNAL_ERROR_MAX_CHARS = 1000;
/** 失败分类里，说明文字可能带外部内容（模型供应商、MCP 服务、异常）的几种：另起一项 source=external（4.5、3.5"来源标注"）。 */
const EXTERNAL_FAILURE_KINDS: readonly InfoFailure["kind"][] = ["model", "other"];

const MODE_LABEL: Record<InfoMode, string> = { web: "联网", local: "本地" };

/** 失败说明里平台自己写的几句（failure.message），投递时按它认出是哪一种。 */
const RESTART_MESSAGE = "平台重启时它还在跑";
const NOT_APPROVED_MESSAGE = "用户没有批准这次联网信息搜集";

// ---------- 小工具 ----------

/** 单行的短标签：空白压成一个空格，超过 n 字截断加省略号。 */
function short(text: string, n: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

function isActive(t: Pick<InfoTask, "status">): boolean {
  return INFO_ACTIVE.includes(t.status);
}

/** 用量是累计值：逐项取大的，乱序到达、最终结果比最后一次 info.usage 小，都不会倒退。 */
function maxUsage(a: InfoUsage, b: InfoUsage): InfoUsage {
  return {
    modelRequests: Math.max(a.modelRequests, b.modelRequests),
    toolCalls: Math.max(a.toolCalls, b.toolCalls),
    pagesFetched: Math.max(a.pagesFetched, b.pagesFetched),
    charsRead: Math.max(a.charsRead, b.charsRead),
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    costUsd: Math.max(a.costUsd, b.costUsd),
  };
}

function limitsOf(s: Settings["info"]): InfoTask["limits"] {
  return {
    maxModelRequests: s.maxModelRequests,
    maxToolCalls: s.maxToolCalls,
    maxPages: s.maxPages,
    maxCharsRead: s.maxCharsRead,
    maxInputTokens: s.maxInputTokens,
    maxCostUsd: s.maxCostUsd,
    timeoutMin: s.timeoutMin,
    resultMaxChars: s.resultMaxChars,
    fetchMaxBytes: s.fetchMaxBytes,
  };
}

function infoAttrs(t: InfoTask, extra?: Record<string, string>): Record<string, string> {
  return { info: t.id, mode: t.mode, ...(t.workOrderId ? { work_order: t.workOrderId } : {}), ...extra };
}

function usageText(u: InfoUsage): string {
  return `已经用掉：模型请求 ${u.modelRequests} 次，工具调用 ${u.toolCalls} 次，抓取 ${u.pagesFetched} 页，读入 ${u.charsRead} 字，输入 ${u.inputTokens} token、输出 ${u.outputTokens} token，花费 $${u.costUsd.toFixed(4)}。`;
}

// ---------- 范围（4.2、4.3 第 3 条） ----------

const DRIVE_ABS = /^[A-Za-z]:[\\/]/;

function isAbsolute(p: string): boolean {
  return p.startsWith("/") || p.startsWith("\\") || DRIVE_ABS.test(p);
}

/** 纯字符串的规范化：分隔符统一成 /，去掉空段和 "."。绝对路径保留开头的 /（Windows 的盘符留在第一段）。 */
function normalizeSegments(p: string): string {
  const segs = p.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  const lead = p.startsWith("/") || p.startsWith("\\") ? "/" : "";
  return lead + segs.join("/");
}

/** path 是不是落在 root 下（含 root 本身）。带盘符的按 Windows 不区分大小写。 */
function within(path: string, root: string): boolean {
  const r = normalizeSegments(root);
  const ci = /^[A-Za-z]:/.test(r);
  const a = ci ? path.toLowerCase() : path;
  const b = ci ? r.toLowerCase() : r;
  if (a === b) return true;
  return a.startsWith(b.endsWith("/") ? b : `${b}/`);
}

/**
 * paths 里的一条（4.2"paths 跑出了根目录"拒绝）：只做字符串检查，不碰文件系统。
 * 相对路径相对每个根目录；绝对路径必须落在某个根目录下。不许有 ".."（不管跑没跑出去，免得和 glob 混在一起说不清）、
 * 网络路径和设备路径（\\主机\…、//…、\\?\、\\.\）、只带盘符的相对路径（C:foo）。
 * 真正读取时 server 的运行器还要按 4.3 第 3 条再查一遍（realpath、文件类型、拒绝读取）。
 */
function scopePath(raw: string, roots: readonly string[]): string {
  const p = raw.trim();
  const shown = short(p, 200);
  if (!p) reject("bad_request", "paths 里不能有空路径");
  if (p.length > MAX_SCOPE_PATH_CHARS) reject("bad_request", `路径太长（超过 ${MAX_SCOPE_PATH_CHARS} 字）：${shown}`);
  if (p.includes("\0")) reject("bad_request", "路径里不能有 NUL 字符");
  if (/^[\\/]{2}/.test(p)) reject("bad_request", `不能用网络路径或设备路径：${shown}`);
  if (/^[A-Za-z]:(?![\\/])/.test(p)) reject("bad_request", `不能用只带盘符的相对路径：${shown}`);
  if (p.split(/[\\/]+/).includes("..")) reject("bad_request", `路径里不能有 ".."，不能跑出根目录：${shown}`);
  const norm = normalizeSegments(p);
  if (!isAbsolute(p)) return norm === "" ? "." : norm;
  if (!roots.some((r) => within(norm, r))) reject("bad_request", `路径不在可读的根目录里：${shown}`);
  return norm;
}

interface Scope {
  roots: string[];
  workspaceIds: string[];
  paths: string[];
}

/**
 * local 模式的根目录（4.3 第 3 条、第 12 节第 30 题）：专业 Dot 只有它选定的工作区（省略时取绑定项目的项目目录），
 * 不加 allowedDirs；总 Dot 只有 allowedDirs，不能读工作区。登记时算好存进 InfoTask.scope，开始时由运行器重新核对。
 */
function localScope(d: Draft, dot: Dot, workspaceIds: readonly string[], paths: readonly string[]): Scope {
  let roots: string[];
  let wsIds: string[];
  if (roleOf(dot) === "chief") {
    if (workspaceIds.length > 0) reject("forbidden", "总 Dot 不能读工作区（D-99）：本地模式只读用户在设置里允许的目录");
    roots = [...new Set(d.settings().info.allowedDirs)];
    wsIds = [];
    if (roots.length === 0) reject("invalid_state", "没有可读的根目录：用户还没在设置里允许任何目录（信息搜集的 allowedDirs），请让用户在设置里配置");
  } else {
    let wss;
    if (workspaceIds.length > 0) {
      wss = [...new Set(workspaceIds)].map((id) => {
        const ws = must(d, "workspaces", id, "工作区");
        if (!dot.projectIds.includes(ws.projectId)) reject("forbidden", `工作区 ${id} 不属于你绑定的项目`);
        if (ws.kind === "merge_temp") reject("bad_request", "合并检查用的临时工作区不能读");
        if (ws.status !== "ready") reject("invalid_state", `工作区 ${id} 现在是 ${ws.status}，不能读`);
        return ws;
      });
    } else {
      wss = d.find("workspaces", { kind: "project_root", status: "ready" }).filter((w) => dot.projectIds.includes(w.projectId));
      if (wss.length === 0) reject("invalid_state", "没有可读的根目录：你没有绑定项目，或者项目目录不可用。请用 workspaceIds 指定工作区");
    }
    roots = [...new Set(wss.map((w) => w.path))];
    wsIds = wss.map((w) => w.id);
  }
  if (paths.length > MAX_SCOPE_PATHS) reject("bad_request", `paths 最多 ${MAX_SCOPE_PATHS} 条`);
  return { roots, workspaceIds: wsIds, paths: [...new Set(paths.map((p) => scopePath(p, roots)))] };
}

// ---------- 状态变化 ----------

/** 进入结束状态。 */
function finish(d: Draft, t: InfoTask, status: InfoTaskStatus, patch: Partial<InfoTask>): InfoTask {
  return d.update("infoTasks", t.id, { ...patch, status, completedAt: d.now });
}

/** queued → running，产生 info.run（排队键 info:<id>，4.1 第 2 条）。由 schedule.ts 调用。 */
export function startInfoTask(d: Draft, infoTaskId: string): void {
  const t = must(d, "infoTasks", infoTaskId, "信息搜集任务");
  if (t.status !== "queued") return;
  // 日志的位置相对数据目录（core 不知道数据目录在哪里），server 读的时候拼上。
  d.update("infoTasks", t.id, { status: "running", startedAt: d.now, logFile: `info/${t.id}/log.jsonl` });
  d.effect({ type: "info.run", payload: { infoTaskId: t.id } });
}

/** 撤掉还在等你批准的请求（任务被停下了，批准也没用了）。 */
function cancelApproval(d: Draft, t: InfoTask): void {
  if (!t.approvalRequestId) return;
  const r = d.get("requests", t.approvalRequestId);
  if (r && r.status === "pending") d.put("requests", { ...r, status: "cancelled", resolvedAt: d.now });
}

type StopBy = NonNullable<InfoTask["stopRequestedBy"]>;

const STOPPED_MESSAGE: Record<StopBy, string> = {
  user: "用户停止了它",
  work_order: "它挂的任务单已经结束",
};

/**
 * 停下一个没结束的任务（你停止、任务单结束，2.4）。awaiting_approval、queued 的当场转 stopped；
 * running 的记 stopRequestedBy，info.run 正在执行就让执行器停下（结果回来时转 stopped）；info.run 还没开始执行的，
 * 执行器不会再送结果回来，当场转 stopped。返回 stopped（当场停下）或 stopping（等结果）。
 * 任务单结束优先于你的停止（结果不再投给 Dot，去向已经写进任务单的通知）；反过来不覆盖。
 */
function stopTask(d: Draft, t: InfoTask, by: StopBy): "stopped" | "stopping" {
  const stopRequestedBy: StopBy = t.stopRequestedBy === "work_order" ? "work_order" : by;
  const failure: InfoFailure = { kind: "stopped", message: STOPPED_MESSAGE[stopRequestedBy] };
  if (t.status === "awaiting_approval" || t.status === "queued") {
    cancelApproval(d, t);
    finish(d, t, "stopped", { stopRequestedBy, failure });
    return "stopped";
  }
  const recs = d.effects({ queueKey: `info:${t.id}`, type: ["info.run"] });
  const running = recs.some((r) => r.status === "running");
  for (const rec of recs) d.cancelEffect(rec);
  if (running) {
    d.update("infoTasks", t.id, { stopRequestedBy });
    return "stopping";
  }
  finish(d, t, "stopped", { stopRequestedBy, failure });
  return "stopped";
}

// ---------- 投递（4.5） ----------

/** 信息搜集结果的全文（info_result 投递和 info_read 分页都用这一份）。 */
export function formatInfoResult(r: InfoResult): string {
  const parts: string[] = [];
  if (!r.submitted) parts.push("（它没有用 submit_result 交回，下面是它最后一条回复）");
  parts.push(`结论：\n${r.summary}`);
  if (r.findings.length > 0) {
    const lines = r.findings.map((f) => `- ${f.claim}${f.sourceRefs.length > 0 ? `［来源 ${f.sourceRefs.join("、")}］` : ""}`);
    parts.push(`发现：\n${lines.join("\n")}`);
  }
  if (r.sources.length > 0) {
    const kind = { url: "网页", file: "文件", mcp: "MCP" } as const;
    const lines = r.sources.map((s) => `[${s.n}] ${kind[s.kind]} ${s.ref}${s.title ? `「${s.title}」` : ""}`);
    parts.push(`来源：\n${lines.join("\n")}`);
  }
  if (r.gaps.length > 0) parts.push(`没查到的：\n${r.gaps.map((g) => `- ${g}`).join("\n")}`);
  return parts.join("\n");
}

/** 结果投递给 Dot（source=agent，D-135）：超过 resultMaxChars 截断，写明全文能用 info_read 看。返回是否截断了。 */
function deliverResult(d: Draft, t: InfoTask, r: InfoResult, partial: boolean): boolean {
  const full = formatInfoResult(r);
  const max = t.limits.resultMaxChars;
  const truncated = full.length > max;
  const text = truncated ? `${full.slice(0, max)}\n…（已截断，共 ${full.length} 字；全文已保存，可用 info_read 查看）` : full;
  deliver(d, { dotId: t.dotId, kind: "info_result", source: "agent", text, attrs: infoAttrs(t, partial ? { partial: "1" } : undefined) });
  return truncated;
}

/** 失败、停止、中断时平台对原因的说明（只放平台自己的话、编号和数字，3.5"来源标注"）。 */
function failureExplanation(t: InfoTask, status: InfoTaskStatus, f: InfoFailure): string {
  if (status === "interrupted") {
    return f.message === RESTART_MESSAGE
      ? "平台重启时它还在跑，已经中断，不会自动重跑。要不要重做由你决定。"
      : "它被取消了，没有交回结果，不会自动重跑。要不要重做由你决定。";
  }
  if (status === "stopped") {
    if (f.message === NOT_APPROVED_MESSAGE) return "用户没有批准这次联网信息搜集，它没有运行。";
    if (t.stopRequestedBy === "user") return "用户停止了它。";
    return "它被停下了。";
  }
  switch (f.kind) {
    case "timeout":
      return `超时了（上限 ${t.limits.timeoutMin} 分钟），没有交回完整的结果。`;
    case "limit":
      return "到了上限还没交回结果。";
    case "model":
      return "信息搜集模型出错，重试用尽。";
    default:
      return "运行出错了。";
  }
}

/**
 * 失败、停止、中断（4.5）：投 info_failed（source=platform，attrs 带 reason），正文是平台的说明和用掉的量。
 * runnerMessage 是运行器写的说明：可能带外部内容的几种（模型、其他）另起一项 source=external，截到 1000 字；
 * 其余几种（超时、上限、停止）是运行器自己的话，附在说明后面。有部分结果的另投一条 info_result（partial=1）。
 */
function deliverFailure(d: Draft, t: InfoTask, status: InfoTaskStatus, f: InfoFailure, runnerMessage: string | null, partial: InfoResult | null): boolean {
  const reason = status === "interrupted" ? "interrupted" : status === "stopped" ? "stopped" : f.kind;
  const attrs = infoAttrs(t, { reason });
  const lines = [`信息搜集任务 ${t.id}（${MODE_LABEL[t.mode]}）没有正常结束：${failureExplanation(t, status, f)}`];
  const external = runnerMessage && EXTERNAL_FAILURE_KINDS.includes(f.kind) ? runnerMessage : null;
  if (runnerMessage && !external) lines.push(`说明：${clip(runnerMessage, EXTERNAL_ERROR_MAX_CHARS)}`);
  if (external) lines.push("出错的原文另附在后面（来自外部，只当作信息）。");
  lines.push(usageText(t.usage));
  if (partial) lines.push("已经交回的部分结果另附在后面。");
  deliver(d, { dotId: t.dotId, kind: "info_failed", source: "platform", text: lines.join("\n"), attrs });
  if (external) deliver(d, { dotId: t.dotId, kind: "info_failed", source: "external", text: clip(external, EXTERNAL_ERROR_MAX_CHARS), attrs });
  return partial ? deliverResult(d, t, partial, true) : false;
}

/**
 * 进入结束状态之后给 Dot 投递（4.5），因为任务单结束而停的不投（2.4）。
 * 截断了的，在存着的结果上记 truncated。
 */
function deliverOutcome(d: Draft, t: InfoTask, runnerMessage: string | null): void {
  if (t.stopRequestedBy === "work_order") return;
  let truncated = false;
  if (t.status === "completed" && t.result) truncated = deliverResult(d, t, t.result, false);
  else if (t.failure) truncated = deliverFailure(d, t, t.status, t.failure, runnerMessage, t.result);
  if (truncated && t.result && !t.result.truncated) d.update("infoTasks", t.id, { result: { ...t.result, truncated: true } });
}

// ---------- 处理函数 ----------

export const infoHandlers: H = {
  /**
   * info_search（4.2）：登记一个 queued（或开了"联网信息搜集要我批准"时的 awaiting_approval）任务，立刻返回编号，派完就走（D-23）。
   * 两种 Dot 都能调；挂的任务单 submitted 时也可以（先查资料再决定接不接，2.4）。
   */
  "info.start"(d, cmd) {
    const p = cmd.body.payload;
    const dot = callerDot(d, cmd) ?? must(d, "dots", p.dotId, "Dot");
    // 去重：同一个 Dot、相同 dedupeKey、还没结束的任务直接返回原来那个（和派活去重一样只匹配还能用的）。
    if (p.dedupeKey) {
      const same = d.find("infoTasks", { dotId: dot.id, dedupeKey: p.dedupeKey, status: [...INFO_ACTIVE] }, { orderBy: "createdAt" })[0];
      if (same) {
        d.put("infoTasks", same);
        d.result = { infoTaskId: same.id, status: same.status, deduplicated: true };
        return;
      }
    }
    const s = d.settings().info;
    if (!s.model) {
      reject("invalid_state", "还没有配置信息搜集模型，请让用户在设置里配置。需要读代码时，也可以先派一个只读的 Codex Agent（D-130）");
    }
    const question = p.question.trim();
    if (!question) reject("bad_request", "问题不能为空");
    const maxChars = p.mode === "web" ? s.webQuestionMaxChars : LOCAL_QUESTION_MAX_CHARS;
    if (question.length > maxChars) {
      const why = p.mode === "web" ? "联网的问题会作为搜索词、网址发出去，请缩短，也不要放本地读到的内容" : "请缩短";
      reject("bad_request", `${MODE_LABEL[p.mode]}模式的问题不能超过 ${maxChars} 字（现在 ${question.length} 字）：${why}`);
    }
    // 本地和联网二选一（4.3 第 5 条）：web 模式不带本地的范围。
    let scope: Scope = { roots: [], workspaceIds: [], paths: [] };
    if (p.mode === "web") {
      if (p.workspaceIds.length > 0 || p.paths.length > 0) {
        reject("bad_request", "联网模式不能指定 workspaceIds、paths：一次信息搜集只能联网或只读本地，二选一");
      }
    } else {
      scope = localScope(d, dot, p.workspaceIds, p.paths);
    }
    if (p.workOrderId) {
      const wo = must(d, "workOrders", p.workOrderId, "任务单");
      // 专业 Dot 挂自己办理的单，总 Dot 挂自己下发的单（4.2）。
      const mine = roleOf(dot) === "chief" ? wo.issuerDotId === dot.id : wo.dotId === dot.id;
      if (!mine) reject("forbidden", "这张任务单不属于你");
      if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    }
    const active = d.find("infoTasks", { dotId: dot.id, status: [...INFO_ACTIVE] }).length;
    if (active >= s.maxQueuedPerDot) {
      reject("limit_exceeded", `你排着和在跑的信息搜集已经有 ${active} 个（上限 ${s.maxQueuedPerDot} 个），等前面的结束`);
    }
    const id = d.newId("infoTask");
    const needsApproval = p.mode === "web" && s.webRequiresApproval;
    let approvalRequestId: string | null = null;
    if (needsApproval) {
      const sources = s.searchSources.filter((x) => x.enabled).map((x) => x.label);
      const mcp = s.mcpServers.filter((x) => x.enabled).map((x) => x.label);
      approvalRequestId = newRequest(d, {
        kind: "info_approval",
        responseCapability: "platform",
        dotId: dot.id,
        title: `批准联网信息搜集：${dot.name}`,
        body: question,
        options: [
          { id: "approve", label: "批准" },
          { id: "reject", label: "不批准" },
        ],
        data: { infoTaskId: id, mode: p.mode, searchSources: sources, mcpServers: mcp },
      }).id;
    }
    d.put("infoTasks", {
      id,
      dotId: dot.id,
      workOrderId: p.workOrderId,
      mode: p.mode,
      question,
      scope,
      status: needsApproval ? "awaiting_approval" : "queued",
      approvalRequestId,
      model: s.model,
      limits: limitsOf(s),
      result: null,
      failure: null,
      usage: emptyInfoUsage(),
      dedupeKey: p.dedupeKey,
      stopRequestedBy: null,
      logFile: null,
      createdAt: d.now,
      updatedAt: d.now,
      startedAt: null,
      completedAt: null,
    });
    // 名额由 schedule 判断，返回的是判断之后的状态（queued 或 running）。
    d.result = () => ({ infoTaskId: id, status: d.get("infoTasks", id)!.status });
  },

  /**
   * 运行器每次模型请求之后提交累计用量（4.1 第 5 条），日花费按它算（3.7）。只收在跑的任务：
   * 已经结束的拒绝（invalid_state，运行器忽略就行），最终用量在结果里。
   */
  "info.usage"(d, cmd) {
    if (cmd.actor !== "runtime") reject("forbidden", "只有信息搜集运行器能提交用量");
    const p = cmd.body.payload;
    const t = must(d, "infoTasks", p.infoTaskId, "信息搜集任务");
    if (t.status !== "running") reject("invalid_state", `信息搜集任务已经是 ${t.status}，用量不再更新`);
    const usage = maxUsage(t.usage, p.usage);
    d.update("infoTasks", t.id, { usage });
    d.result = { infoTaskId: t.id, usage };
  },

  /**
   * 你在网页上停止（2.4、4.5）：awaiting_approval、queued 的当场转 stopped，Dot 收到 info_failed（reason=stopped）；
   * running 的记 stopRequestedBy=user，让执行器停下 info.run，结果回来时转 stopped 再投递。
   */
  "info.stop"(d, cmd) {
    const t = must(d, "infoTasks", cmd.body.payload.infoTaskId, "信息搜集任务");
    if (!isActive(t)) reject("invalid_state", `这个信息搜集任务已经是 ${t.status}`);
    const outcome = stopTask(d, t, "user");
    const next = d.get("infoTasks", t.id)!;
    if (outcome === "stopped") deliverOutcome(d, next, null);
    d.result = { infoTaskId: t.id, status: next.status, ...(outcome === "stopping" ? { stopRequested: true } : {}) };
  },
};

/**
 * 你回复 info_approval 请求（m2-spec 4.2）：approve 转 queued（schedule 照常启动）；reject 转 stopped，
 * Dot 收到 info_failed，你写的理由另以 source=user 投给它。请求照平台请求的约定直接转 resolved。
 * 由 handlers/request.ts 的 respondPlatform 转调（那里已经核对过请求还在 pending、是你回复的）。
 */
export function respondInfoApproval(d: Draft, r: Request, optionId: string | null, text: string | null): void {
  const v = (optionId ?? "").trim().toLowerCase();
  if (v !== "approve" && v !== "reject") reject("bad_request", "请选择 approve 或 reject");
  d.put("requests", { ...r, status: "resolved", response: { decision: v, note: text }, answeredBy: "user", answeredAt: d.now, resolvedAt: d.now });
  const infoTaskId = (r.data as { infoTaskId?: unknown } | null)?.infoTaskId;
  const t = typeof infoTaskId === "string" ? d.get("infoTasks", infoTaskId) : null;
  if (!t || t.status !== "awaiting_approval" || t.approvalRequestId !== r.id) return;
  if (v === "approve") {
    d.update("infoTasks", t.id, { status: "queued" });
    return;
  }
  const next = finish(d, t, "stopped", { stopRequestedBy: "user", failure: { kind: "stopped", message: NOT_APPROVED_MESSAGE } });
  deliverOutcome(d, next, null);
  const note = text?.trim();
  if (note) {
    deliver(d, {
      dotId: t.dotId,
      kind: "user_reply",
      source: "user",
      text: escapeEnvelope(`你没有批准联网信息搜集 ${t.id}。\n说明：${note}`),
      attrs: { request: r.id, info: t.id },
    });
  }
}

/**
 * info.run 的结果（m2-spec 4.1 第 6 条、4.5）：把 InfoTask 改成结束状态，给 Dot 投递。只结算一次：
 * 任务已经结束的（比如重启对账已经转了 interrupted，执行器又来一条 cancelled），什么也不做。
 *
 * | 执行器的结论 | 结果 | 任务转成 |
 * | --- | --- | --- |
 * | succeeded | completed | completed |
 * | succeeded | failed / stopped | failed / stopped（带部分结果） |
 * | cancelled（停止优先） | 不为 null | stopped，带上部分结果（完成了的就是完整结果）和用量 |
 * | cancelled | null | 有 stopRequestedBy 转 stopped，没有转 interrupted |
 * | failed（处理函数抛了致命错误、结果格式不对） | — | failed（kind=other） |
 *
 * 由 handlers/results.ts 的 HANDLE 转调。
 */
export function onInfoRunResult(d: Draft, x: ResultCtx<"info.run">): void {
  const t = d.get("infoTasks", x.body.payload.infoTaskId);
  if (!t) return x.note("信息搜集任务不存在");
  if (INFO_TASK_TERMINAL.includes(t.status)) return x.note(`信息搜集任务已经是 ${t.status}，结果不再处理`);
  if (t.status !== "running") return x.note(`信息搜集任务是 ${t.status}，不在等这个结果`);
  const r = x.result;
  let status: InfoTaskStatus;
  let result: InfoResult | null = null;
  let failure: InfoFailure | null = null;
  let runnerMessage: string | null = null;
  let usage = t.usage;
  const stopped = (): InfoFailure => ({ kind: "stopped", message: t.stopRequestedBy ? STOPPED_MESSAGE[t.stopRequestedBy] : "它被停下了" });
  if (x.outcome === "succeeded" && r) {
    usage = maxUsage(t.usage, r.usage);
    if (r.status === "completed") {
      status = "completed";
      result = r.result;
    } else {
      status = r.status;
      result = r.partial;
      failure = r.failure;
      runnerMessage = r.failure.message;
    }
  } else if (x.outcome === "cancelled") {
    if (r) {
      usage = maxUsage(t.usage, r.usage);
      status = "stopped";
      result = r.status === "completed" ? r.result : r.partial;
      failure = stopped();
    } else if (t.stopRequestedBy) {
      status = "stopped";
      failure = stopped();
    } else {
      status = "interrupted";
      failure = { kind: "interrupted", message: "运行被取消了" };
    }
  } else {
    status = "failed";
    runnerMessage = x.failure?.message ?? x.error ?? "原因未知";
    failure = { kind: "other", message: runnerMessage };
  }
  const next = finish(d, t, status, { result, failure, usage });
  deliverOutcome(d, next, runnerMessage);
}

/**
 * 任务单结束时停下挂在上面的信息搜集任务（m2-spec 2.4）：awaiting_approval、queued 的当场转 stopped，
 * running 的记 stopRequestedBy=work_order 并让执行器停下 info.run。都不投 info_failed（4.5）：
 * 返回每个任务的去向（按登记先后），A 块写进取消通知或工具结果。
 */
export function stopInfoTasksOf(d: Draft, workOrderId: string): InfoTaskStopOutcome[] {
  const out: InfoTaskStopOutcome[] = [];
  for (const t of d.find("infoTasks", { workOrderId, status: [...INFO_ACTIVE] }, { orderBy: "createdAt" })) {
    const before = t.status as InfoTaskStopOutcome["before"];
    out.push({ infoTaskId: t.id, before, outcome: stopTask(d, t, "work_order") });
  }
  return out;
}

/** stopInfoTasksOf 返回的一项。 */
export interface InfoTaskStopOutcome {
  infoTaskId: string;
  /** 停之前的状态。 */
  before: "awaiting_approval" | "queued" | "running";
  /** stopped：当场停下；stopping：在跑，等 info.run 的结果回来再转 stopped。 */
  outcome: "stopped" | "stopping";
}

/**
 * 重启对账时还在跑的信息搜集任务（m2-spec 4.8、7.8 第 1 条）。info.run 绑在平台进程上（PROCESS_BOUND_EFFECTS），
 * 对账的第 5 步已经取消了它；这里再保险取消一次。你停的转 stopped，Dot 收到 info_failed（reason=stopped）；
 * 任务单结束停的转 stopped，不投；其余转 interrupted，Dot 收到 info_failed（reason=interrupted），不自动重跑（D-126 的思路）。
 * 用量照最后一次 info.usage，日花费照样算。awaiting_approval、queued 的不动：照常等批准、由 schedule 启动。
 * 返回写进重启摘要的行（给你看）；没有就返回空数组，摘要和 M1 一样。
 */
export function reconcileInfoTasks(d: Draft): string[] {
  const lines: string[] = [];
  for (const t of d.find("infoTasks", { status: "running" }, { orderBy: "createdAt" })) {
    for (const rec of d.effects({ queueKey: `info:${t.id}`, type: ["info.run"] })) d.cancelEffect(rec, { force: true });
    const dotName = d.get("dots", t.dotId)?.name ?? t.dotId;
    const label = `「${short(t.question, 60)}」（${t.id}，${dotName}，${MODE_LABEL[t.mode]}）`;
    let next: InfoTask;
    if (t.stopRequestedBy === "user") {
      next = finish(d, t, "stopped", { failure: { kind: "stopped", message: STOPPED_MESSAGE.user } });
      lines.push(`- ${label}：你停止了它，平台重启前还没停下，已按停止处理`);
    } else if (t.stopRequestedBy === "work_order") {
      next = finish(d, t, "stopped", { failure: { kind: "stopped", message: STOPPED_MESSAGE.work_order } });
      lines.push(`- ${label}：它挂的任务单已经结束，已按停止处理`);
    } else {
      next = finish(d, t, "interrupted", { failure: { kind: "interrupted", message: RESTART_MESSAGE } });
      lines.push(`- ${label}：被中断，已告诉 Dot，不会自动重跑`);
    }
    deliverOutcome(d, next, null);
  }
  return lines;
}

/**
 * 一个 Dot 某一天的信息搜集花费（3.7）：按 InfoTask.startedAt 算是哪一天（onDay 由调用方给，DotRuntime 用本地日期），
 * 结束的取最终用量，在跑的取最新一次 info.usage 带的值，中断的取最后一次的。DotRuntime 的日花费上限要加上它（E 块）。
 */
export function infoCostOf(view: Pick<StateView, "find">, dotId: string, onDay: (startedAt: string) => boolean): number {
  let sum = 0;
  for (const t of view.find("infoTasks", { dotId })) {
    if (t.startedAt && onDay(t.startedAt)) sum += t.usage.costUsd;
  }
  return sum;
}
