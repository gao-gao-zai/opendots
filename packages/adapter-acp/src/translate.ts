// SPDX-License-Identifier: GPL-3.0-or-later
// ACP → OpenDots 的翻译（m4-spec 4.5、4.6）：工具调用的条目类型、内容文字、结束原因、错误分类、配置项。都是纯函数。
import type * as acp from "@agentclientprotocol/sdk";
import type { DriverItem, TurnFailureKind } from "@opendots/contracts";

type FileChange = NonNullable<DriverItem["files"]>[number];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 内容块的文字；不是文字的写一个占位。 */
export function blockText(block: unknown): string {
  if (!isRecord(block)) return "";
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "resource_link":
      return `[${typeof block.name === "string" ? block.name : "链接"}](${typeof block.uri === "string" ? block.uri : ""})`;
    case "resource": {
      const r = block.resource;
      if (isRecord(r) && typeof r.text === "string") return r.text;
      return "[资源]";
    }
    case "image":
      return "[图片]";
    case "audio":
      return "[音频]";
    default:
      return "";
  }
}

/** 工具调用的累积状态（tool_call 建立，tool_call_update 逐项覆盖）。 */
export interface ToolState {
  toolCallId: string;
  title: string | null;
  name: string | null;
  kind: string | null;
  status: string | null;
  content: unknown[] | null;
  locations: unknown[] | null;
  rawInput: unknown;
  rawOutput: unknown;
}

export function emptyTool(toolCallId: string): ToolState {
  return { toolCallId, title: null, name: null, kind: null, status: null, content: null, locations: null, rawInput: undefined, rawOutput: undefined };
}

/** 把 tool_call / tool_call_update（或权限请求里的 toolCall）合进状态；没给的字段不动。 */
export function mergeTool(prev: ToolState, u: Partial<acp.ToolCallUpdate> | Record<string, unknown>): ToolState {
  const v = u as Record<string, unknown>;
  const next = { ...prev };
  if (typeof v.title === "string") next.title = v.title;
  if (typeof v.name === "string") next.name = v.name;
  if (typeof v.kind === "string") next.kind = v.kind;
  if (typeof v.status === "string") next.status = v.status;
  if (Array.isArray(v.content)) next.content = v.content;
  if (Array.isArray(v.locations)) next.locations = v.locations;
  if (v.rawInput !== undefined && v.rawInput !== null) next.rawInput = v.rawInput;
  if (v.rawOutput !== undefined && v.rawOutput !== null) next.rawOutput = v.rawOutput;
  return next;
}

export function toolStatus(s: string | null): DriverItem["status"] {
  if (s === "completed") return "completed";
  if (s === "failed") return "failed";
  return "in_progress";
}

export function isToolDone(s: string | null): boolean {
  return s === "completed" || s === "failed";
}

const MCP_NAME = /^mcp__(.+?)__(.+)$/;

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** 命令：rawInput.command（字符串或参数数组）。 */
function commandOf(rawInput: unknown): string | null {
  if (!isRecord(rawInput)) return null;
  const c = rawInput.command ?? rawInput.cmd;
  if (typeof c === "string" && c !== "") return c;
  if (Array.isArray(c) && c.every((x) => typeof x === "string")) return c.join(" ");
  return null;
}

/** apply_patch 补丁里写到的文件。 */
function patchFiles(patch: string): FileChange[] {
  const out: FileChange[] = [];
  const re = /^\*\*\* (Add|Update|Delete) File: (.+)$/gm;
  for (let m = re.exec(patch); m !== null; m = re.exec(patch)) {
    const kind = m[1] === "Add" ? "add" : m[1] === "Delete" ? "delete" : "update";
    out.push({ path: m[2]!.trim(), kind, added: null, removed: null });
  }
  return out;
}

/** 改到的文件：locations、diff 内容、rawInput 里的路径（m4-spec 4.5）。 */
export function filesOf(t: ToolState): FileChange[] | null {
  const byPath = new Map<string, FileChange>();
  const add = (path: string, kind: FileChange["kind"]) => {
    if (!byPath.has(path)) byPath.set(path, { path, kind, added: null, removed: null });
  };
  const defaultKind: FileChange["kind"] = t.kind === "delete" ? "delete" : "update";
  for (const c of t.content ?? []) {
    if (isRecord(c) && c.type === "diff" && typeof c.path === "string") add(c.path, c.oldText === undefined || c.oldText === null ? "add" : "update");
  }
  for (const l of t.locations ?? []) {
    if (isRecord(l) && typeof l.path === "string") add(l.path, defaultKind);
  }
  if (isRecord(t.rawInput)) {
    for (const k of ["path", "file_path", "filePath", "file"]) {
      const p = str(t.rawInput[k]);
      if (p) add(p, defaultKind);
    }
    for (const k of ["patch", "input"]) {
      const p = str(t.rawInput[k]);
      if (p) for (const f of patchFiles(p)) add(f.path, f.kind);
    }
  }
  return byPath.size ? [...byPath.values()] : null;
}

/** 工具调用内容里的文字（完成时作为输出）。 */
export function toolOutput(t: ToolState): string | null {
  const parts: string[] = [];
  for (const c of t.content ?? []) {
    if (!isRecord(c)) continue;
    if (c.type === "content") parts.push(blockText(c.content));
    else if (c.type === "diff" && typeof c.path === "string") parts.push(`--- ${c.path}\n${typeof c.newText === "string" ? c.newText : ""}`);
  }
  const text = parts.filter((p) => p !== "").join("\n");
  if (text !== "") return text;
  if (t.rawOutput !== undefined) return typeof t.rawOutput === "string" ? t.rawOutput : JSON.stringify(t.rawOutput, null, 2);
  return null;
}

export interface ToolShape {
  type: "command" | "file_change" | "tool_call";
  command: string | null;
  files: FileChange[] | null;
  tool: { server: string | null; name: string } | null;
}

/**
 * 工具调用的条目类型（m4-spec 4.5）：MCP 工具 → tool_call；execute → command；edit、delete、move → file_change；
 * 条目带了"按工具名映射"的表（dsh）时先查表。字段对不上就退回 tool_call，内容照样完整显示。
 */
export function toolShape(t: ToolState, toolMap: Readonly<Record<string, "command" | "file_change">> | null): ToolShape {
  const name = t.name ?? t.title ?? "";
  const mcp = MCP_NAME.exec(name) ?? MCP_NAME.exec(t.title ?? "");
  if (mcp) return { type: "tool_call", command: null, files: null, tool: { server: mcp[1]!, name: mcp[2]! } };
  const mapped = toolMap ? (toolMap[t.title ?? ""] ?? toolMap[t.name ?? ""] ?? null) : null;
  const want = mapped ?? (t.kind === "execute" ? "command" : t.kind === "edit" || t.kind === "delete" || t.kind === "move" ? "file_change" : null);
  if (want === "command") {
    const command = commandOf(t.rawInput);
    if (command) return { type: "command", command, files: null, tool: null };
  } else if (want === "file_change") {
    const files = filesOf(t);
    if (files) return { type: "file_change", command: null, files, tool: null };
  }
  return { type: "tool_call", command: null, files: null, tool: { server: null, name: name || "工具" } };
}

/** tool_call 条目的说明文字：标题和参数。 */
export function toolText(t: ToolState): string | null {
  const parts: string[] = [];
  if (t.title) parts.push(t.title);
  if (t.rawInput !== undefined) parts.push(clip(typeof t.rawInput === "string" ? t.rawInput : JSON.stringify(t.rawInput, null, 2), 4000));
  return parts.length ? parts.join("\n") : null;
}

export function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…（共 ${s.length} 字）` : s;
}

// ---------- 轮次结果（m4-spec 4.5） ----------

export interface TurnOutcome {
  status: "completed" | "interrupted" | "failed";
  failure: { kind: TurnFailureKind; message: string } | null;
  /** 正常结束但被截断，另记一个说明条目。 */
  notice: string | null;
}

export function stopReasonOutcome(stopReason: unknown): TurnOutcome {
  switch (stopReason) {
    case "end_turn":
      return { status: "completed", failure: null, notice: null };
    case "cancelled":
      return { status: "interrupted", failure: null, notice: null };
    case "max_tokens":
      return { status: "completed", failure: null, notice: "这一轮因为输出长度到了上限被截断（max_tokens）" };
    case "max_turn_requests":
      return { status: "completed", failure: null, notice: "这一轮因为模型请求次数到了上限被截断（max_turn_requests）" };
    case "refusal":
      return { status: "failed", failure: { kind: "other", message: "智能体拒绝继续（refusal）" }, notice: null };
    default:
      return { status: "completed", failure: null, notice: `智能体用不认识的原因结束了这一轮：${String(stopReason)}` };
  }
}

/** 错误响应里给人看的文字：message 加上 data.details（dsh 是 `turn failed: <原因>`）。 */
export function rpcErrorText(err: { code: number; message: string; data?: unknown }): string {
  const parts = [err.message];
  const d = err.data;
  if (typeof d === "string") parts.push(d);
  else if (isRecord(d)) {
    for (const k of ["details", "detail", "message", "error"]) {
      const v = d[k];
      if (typeof v === "string" && v !== "" && !parts.includes(v)) parts.push(v);
    }
  }
  return parts.filter((p) => p !== "").join("：");
}

/** 额度用尽（余额、配额、计费）。限流（429、rate limit）不算：等一会儿就好，按 other 处理。 */
const USAGE_LIMIT_PATTERNS: RegExp[] = [
  /insufficient[\s_-]*(balance|quota|credit|funds)/i,
  /余额不足|欠费|额度(已)?用(尽|完)|配额/,
  /quota/i,
  /billing|payment required|credit balance/i,
  /\b402\b/,
  /usage[\s_-]*limit/i,
];
/** 上下文超长。 */
const CONTEXT_PATTERNS: RegExp[] = [
  /context[\s_-]*(length|window|limit)/i,
  /maximum context/i,
  /prompt is too long/i,
  /too many tokens|token limit/i,
  /上下文(过长|超长|超出)/,
];

/**
 * 按错误文本分类（m4-spec 4.5）。规则是内置 dsh 和常见上游的说法；真实验收时补齐。
 * 认不出的一律 other。
 */
export function classifyError(text: string): TurnFailureKind {
  if (USAGE_LIMIT_PATTERNS.some((r) => r.test(text))) return "usage_limit";
  if (CONTEXT_PATTERNS.some((r) => r.test(text))) return "context";
  return "other";
}

// ---------- 配置项（m4-spec 4.3） ----------

export interface FlatOption {
  value: string;
  name: string;
}

/** 选择型配置项的所有可选值（分组的摊平）。 */
export function selectOptions(o: acp.SessionConfigOption): FlatOption[] {
  if (o.type !== "select") return [];
  const out: FlatOption[] = [];
  for (const x of o.options as unknown[]) {
    if (!isRecord(x)) continue;
    if (Array.isArray(x.options)) {
      for (const y of x.options as unknown[]) if (isRecord(y) && typeof y.value === "string") out.push({ value: y.value, name: typeof y.name === "string" ? y.name : y.value });
    } else if (typeof x.value === "string") {
      out.push({ value: x.value, name: typeof x.name === "string" ? x.name : x.value });
    }
  }
  return out;
}

export function findCategory(options: readonly acp.SessionConfigOption[] | null | undefined, category: string): acp.SessionConfigOption | null {
  return (options ?? []).find((o) => o.type === "select" && o.category === category) ?? null;
}

/** 模型按显示名找（Dot 和网页只看显示名），其次按值，最后不分大小写的显示名。 */
export function matchModel(o: acp.SessionConfigOption, wanted: string): FlatOption | null {
  const opts = selectOptions(o);
  return opts.find((x) => x.name === wanted) ?? opts.find((x) => x.value === wanted) ?? opts.find((x) => x.name.toLowerCase() === wanted.toLowerCase()) ?? null;
}

/** 思考强度按值找，其次不分大小写的显示名。 */
export function matchEffort(o: acp.SessionConfigOption, wanted: string): FlatOption | null {
  const opts = selectOptions(o);
  const w = wanted.toLowerCase();
  return opts.find((x) => x.value === wanted) ?? opts.find((x) => x.value.toLowerCase() === w || x.name.toLowerCase() === w) ?? null;
}

/** 配置项当前值的显示名。 */
export function currentName(o: acp.SessionConfigOption | null): string | null {
  if (!o || o.type !== "select") return null;
  const cur = o.currentValue;
  return selectOptions(o).find((x) => x.value === cur)?.name ?? (typeof cur === "string" ? cur : null);
}
