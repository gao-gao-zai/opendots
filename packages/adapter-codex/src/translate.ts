// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 通知 → 统一事件的纯翻译函数（m1-spec 4.3、4.4 的通知对应表）。
import { ids, type AgentEvent, type DriverItem, type TurnFailureKind } from "@opendots/contracts";
import type {
  CodexErrorInfo,
  FileUpdateChange,
  NotificationParams,
  RateLimitWindow,
  ThreadItem,
  ThreadItemOf,
  Turn,
  TurnError,
} from "./protocol.ts";

type ItemStatus = DriverItem["status"];
type FileChangeEntry = NonNullable<DriverItem["files"]>[number];

function nativeStatus(s: "inProgress" | "completed" | "failed" | "declined"): ItemStatus {
  return s === "inProgress" ? "in_progress" : s;
}

function phaseStatus(phase: "started" | "completed"): ItemStatus {
  return phase === "started" ? "in_progress" : "completed";
}

function nonEmpty(s: string | null | undefined): string | null {
  return s === null || s === undefined || s === "" ? null : s;
}

/** 文本的行数；末尾的换行不算新的一行。 */
export function countLines(text: string): number {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/** 统一 diff 里增删的行数；有 `@@` 时只数各段之内的，跳过文件头。 */
export function countDiffLines(diff: string): { added: number; removed: number } {
  const lines = diff.split("\n");
  const hasHunk = lines.some((l) => l.startsWith("@@"));
  let inHunk = !hasHunk;
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (l.startsWith("+")) added++;
    else if (l.startsWith("-")) removed++;
  }
  return { added, removed };
}

/** 文件改动：新建和删除时 diff 是文件内容，修改时是统一 diff。 */
export function fileChangeEntry(c: FileUpdateChange): FileChangeEntry {
  switch (c.kind.type) {
    case "add":
      return { path: c.path, kind: "add", added: countLines(c.diff), removed: 0 };
    case "delete":
      return { path: c.path, kind: "delete", added: 0, removed: c.diff === "" ? null : countLines(c.diff) };
    case "update": {
      const { added, removed } = c.diff === "" ? { added: null, removed: null } : countDiffLines(c.diff);
      return { path: c.kind.move_path ?? c.path, kind: "update", added, removed };
    }
  }
}

function baseItem(agentId: string, nativeId: string, type: DriverItem["type"], status: ItemStatus): DriverItem {
  return {
    id: ids.codexItem(agentId, nativeId),
    nativeId,
    type,
    status,
    text: null,
    command: null,
    cwd: null,
    exitCode: null,
    output: null,
    files: null,
    requestId: null,
  };
}

/** 联网搜索在 tool_call 条目里的工具名（m2-spec 2.2）：它不属于任何 MCP 服务器，server 为 null。 */
export const WEB_SEARCH_TOOL = "web_search";

/** 联网搜索条目的说明：搜索写查询词，打开网页写网址，页内查找写查找的内容。 */
function webSearchText(item: ThreadItemOf<"webSearch">): string {
  const a = item.action;
  switch (a?.type) {
    case "search": {
      const qs = a.queries && a.queries.length > 0 ? a.queries.join("；") : (a.query ?? item.query);
      return `网页搜索：${qs}`;
    }
    case "openPage":
      return `打开网页：${a.url ?? item.query}`;
    case "findInPage":
      return `在网页里查找「${a.pattern ?? ""}」：${a.url ?? item.query}`;
    default:
      return `网页搜索：${item.query}`;
  }
}

/** 不进时间线的条目种类。 */
const SKIPPED_ITEM_TYPES: ReadonlySet<string> = new Set(["hookPrompt", "functionCallOutput"]);

/** 时间线条目的快照。不进时间线的种类返回 null。 */
export function translateItem(agentId: string, item: ThreadItem, phase: "started" | "completed"): DriverItem | null {
  if (SKIPPED_ITEM_TYPES.has(item.type)) return null;
  switch (item.type) {
    case "userMessage": {
      const d = baseItem(agentId, item.id, "user_message", phaseStatus(phase));
      const text = item.content
        .flatMap((c) => (c.type === "text" ? [c.text] : []))
        .join("\n");
      return { ...d, text: nonEmpty(text) };
    }
    case "agentMessage":
      return { ...baseItem(agentId, item.id, "assistant_message", phaseStatus(phase)), text: nonEmpty(item.text) };
    case "reasoning": {
      const text = item.summary.length ? item.summary.join("\n\n") : item.content.join("\n\n");
      return { ...baseItem(agentId, item.id, "reasoning", phaseStatus(phase)), text: nonEmpty(text) };
    }
    case "commandExecution": {
      const done = item.status !== "inProgress";
      return {
        ...baseItem(agentId, item.id, "command", nativeStatus(item.status)),
        command: item.command,
        cwd: item.cwd,
        exitCode: item.exitCode,
        // 完整输出只在条目完成时给（D-145）。
        output: done ? (item.aggregatedOutput ?? "") : null,
      };
    }
    case "fileChange":
      return {
        ...baseItem(agentId, item.id, "file_change", nativeStatus(item.status)),
        files: item.changes.map(fileChangeEntry),
      };
    case "contextCompaction":
      return { ...baseItem(agentId, item.id, "compaction", phaseStatus(phase)), text: phase === "completed" ? "上下文已压缩" : "正在压缩上下文" };
    // MCP 工具、动态工具、联网搜索都翻成 tool_call（m2-spec 2.2），按条目算工具调用次数（5.2）。
    // OpenDots 自己注入的报告服务（submit_report）照样记成条目，server 就是注入时的名字（Agent.reportServerName：M5 起新会话 opendots_agent，老会话 opendots，m5-spec 5.10），平台据此不计数。
    case "mcpToolCall": {
      const status: ItemStatus = item.status === "inProgress" ? "in_progress" : item.status;
      const err = item.error ? `：${item.error.message}` : "";
      return {
        ...baseItem(agentId, item.id, "tool_call", status),
        text: `调用 MCP 工具 ${item.server}.${item.tool}${err}`,
        tool: { server: item.server, name: item.tool },
      };
    }
    case "dynamicToolCall": {
      // success 为 false 时，条目状态可能仍是 completed：以 success 为准。
      const status: ItemStatus = item.status === "inProgress" ? "in_progress" : item.success === false ? "failed" : item.status;
      const name = item.namespace ? `${item.namespace}.${item.tool}` : item.tool;
      return { ...baseItem(agentId, item.id, "tool_call", status), text: `调用工具 ${name}`, tool: { server: item.namespace, name: item.tool } };
    }
    case "webSearch":
      return { ...baseItem(agentId, item.id, "tool_call", phaseStatus(phase)), text: webSearchText(item), tool: { server: null, name: WEB_SEARCH_TOOL } };
    case "plan":
      return { ...baseItem(agentId, item.id, "notice", phaseStatus(phase)), text: nonEmpty(item.text) };
    case "imageView":
      return { ...baseItem(agentId, item.id, "notice", phaseStatus(phase)), text: `查看图片：${item.path}` };
    case "enteredReviewMode":
    case "exitedReviewMode":
      return { ...baseItem(agentId, item.id, "notice", phaseStatus(phase)), text: `${item.type === "enteredReviewMode" ? "进入" : "退出"}审查：${item.review}` };
    default:
      return { ...baseItem(agentId, item.id, "notice", phaseStatus(phase)), text: `Codex 条目：${item.type}` };
  }
}

/** 用量（D-123）：上下文占用取 `last`；只有 totalTokens、其余为 0 的是压缩后的估计值。 */
export function translateTokenUsage(p: NotificationParams<"thread/tokenUsage/updated">): Extract<AgentEvent, { type: "usage.updated" }> {
  const last = p.tokenUsage.last;
  const isEstimate = last.totalTokens > 0 && last.inputTokens === 0 && last.outputTokens === 0;
  return {
    type: "usage.updated",
    contextTokens: last.totalTokens,
    isEstimate,
    totalTokens: p.tokenUsage.total.totalTokens,
    window: p.tokenUsage.modelContextWindow,
    // Codex 不报花费（m4-spec 5.8 的 costUsd 只有 Claude 给）。
    costUsd: null,
  };
}

/** Codex 的时间是 Unix 秒。 */
export function epochSecondsToIso(sec: number): string {
  return new Date(sec * 1000).toISOString();
}

function maxBy<T>(xs: T[], f: (x: T) => number): T | null {
  let best: T | null = null;
  for (const x of xs) if (best === null || f(x) > f(best)) best = x;
  return best;
}

/** 额度通知（D-156）：每次都记 account.updated；`rateLimitReachedType` 非空时才算真正受限。 */
export function translateRateLimits(p: NotificationParams<"account/rateLimits/updated">): {
  account: Extract<AgentEvent, { type: "account.updated" }>;
  limit: Extract<AgentEvent, { type: "limit.reached" }> | null;
} {
  const rl = p.rateLimits;
  const windows = [rl.primary, rl.secondary].filter((w): w is RateLimitWindow => w !== null);
  const top = maxBy(windows, (w) => w.usedPercent);
  const reached = rl.rateLimitReachedType !== null;
  const account: Extract<AgentEvent, { type: "account.updated" }> = {
    type: "account.updated",
    usedPercent: top ? top.usedPercent : null,
    resetsAt: top && top.resetsAt !== null ? epochSecondsToIso(top.resetsAt) : null,
    reached,
    raw: rl,
  };
  if (!reached) return { account, limit: null };
  // 受限时取用满了的窗口里最晚的恢复时间；看不出哪个用满时，取所有窗口里最晚的。
  const withReset = windows.filter((w) => w.resetsAt !== null);
  const full = withReset.filter((w) => w.usedPercent >= 100);
  const pick = maxBy(full.length ? full : withReset, (w) => w.resetsAt ?? 0);
  return {
    account,
    limit: {
      type: "limit.reached",
      resetsAt: pick && pick.resetsAt !== null ? epochSecondsToIso(pick.resetsAt) : null,
      message: `Codex 额度已达上限（${rl.rateLimitReachedType}）`,
    },
  };
}

export function failureKindOf(info: CodexErrorInfo | null): TurnFailureKind {
  if (info === "usageLimitExceeded") return "usage_limit";
  if (info === "contextWindowExceeded") return "context";
  if (typeof info === "object" && info !== null) {
    if ("usageLimitExceeded" in info) return "usage_limit";
    if ("contextWindowExceeded" in info) return "context";
  }
  return "other";
}

export function errorText(e: TurnError): string {
  return e.additionalDetails ? `${e.message}\n${e.additionalDetails}` : e.message;
}

/** turn/completed 的结束方式和失败原因。 */
export function turnOutcome(turn: Turn): {
  status: "completed" | "interrupted" | "failed";
  failure: { kind: TurnFailureKind; message: string } | null;
} {
  // inProgress 不该出现在 turn/completed 里，按失败处理。
  const status = turn.status === "inProgress" ? "failed" : turn.status;
  if (status !== "failed") return { status, failure: null };
  if (!turn.error) return { status, failure: { kind: "other", message: "这一轮失败了，Codex 没有给出原因" } };
  return { status, failure: { kind: failureKindOf(turn.error.codexErrorInfo), message: errorText(turn.error) } };
}

/** 插话失败的种类（D-121）。 */
export function steerErrorKind(message: string, data: unknown): "no_active_turn" | "not_steerable" | null {
  const info = typeof data === "object" && data !== null ? (data as { codexErrorInfo?: unknown }).codexErrorInfo : undefined;
  if (typeof info === "object" && info !== null && "activeTurnNotSteerable" in info) return "not_steerable";
  if (info === "activeTurnNotSteerable") return "not_steerable";
  if (/no active turn to steer/i.test(message)) return "no_active_turn";
  if (/expected active turn id .* but found/i.test(message)) return "no_active_turn";
  return null;
}
