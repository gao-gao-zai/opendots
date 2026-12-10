// SPDX-License-Identifier: MIT
// canUseTool 怎么答（m4-spec 3.3）和审批、提问请求（5.7）。纯函数：路径解析可注入，不碰 SDK。
// 自动应答只用来实现档位本身，越档的操作一律进收件箱（第 15 节第 7 条）。
import fs from "node:fs";
import path from "node:path";
import type { RunnerDriverRequest, RunnerPreset, RunnerRequestResponse } from "./protocol.ts";
import type { SdkCanUseToolOptions, SdkPermissionResult, SdkPermissionUpdate } from "./sdk-types.ts";

export const READ_ONLY_DENY_MESSAGE = "只读档位不能执行命令，需要的话在汇报里写明";
export const DENY_READ_MESSAGE = "这个路径在拒绝读取清单里，不能读";
export const USER_DENY_MESSAGE = "用户拒绝了这个操作";
export const USER_STOP_MESSAGE = "用户拒绝了这个操作，并要求先停下";

/** 读文件的工具和它们的路径参数。CLI 里实际只有 Read（claude 验证 4.1），其余是以防万一。 */
const READ_TOOLS: Readonly<Record<string, readonly string[]>> = {
  Read: ["file_path"],
  NotebookRead: ["notebook_path"],
  Glob: ["path"],
  Grep: ["path"],
  LS: ["path"],
};

export const ASK_USER_QUESTION = "AskUserQuestion";

/** 回复格式不对，请求保持等待。 */
export class InvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidResponseError";
  }
}

export interface PermissionContext {
  agentId: string;
  generation: number;
  preset: RunnerPreset;
  cwd: string;
  /** 拒绝读取清单（m4-spec 9.4）。Claude 另外拒绝 /proc。 */
  denyRead: string[];
  /** 私有临时目录，在清单里也照样能读。 */
  tmpDir: string | null;
  /** 自己的状态目录（`<数据目录>/agents/<名字>/`），在清单里也照样能读。 */
  stateDir?: string | null;
  /** 解析真实路径；默认 fs.realpathSync.native。不存在的路径交给 resolveReal 处理。 */
  realpath?: (p: string) => string;
}

export type ToolDecision =
  | { action: "allow"; result: SdkPermissionResult }
  | { action: "deny"; result: SdkPermissionResult }
  | {
      action: "ask";
      request: RunnerDriverRequest;
      /** 把核心的回复换成 SDK 的应答；格式不对时抛 InvalidResponseError。 */
      answer(response: RunnerRequestResponse): SdkPermissionResult;
    };

const PROC = "/proc";

function defaultRealpath(p: string): string {
  return fs.realpathSync.native(p);
}

/** 真实路径；不存在的部分从最近一个存在的上级接上去（符号链接照样解开）。 */
export function resolveReal(p: string, realpath: (p: string) => string = defaultRealpath): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpath(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

function inside(child: string, parent: string): boolean {
  if (child === parent) return true;
  const base = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(base);
}

/** 这个路径是否不能读：解析成真实路径后落在清单或 /proc 里，又不在自己的私有临时目录、状态目录里。 */
export function isReadDenied(ctx: PermissionContext, file: string): boolean {
  const rp = ctx.realpath ?? defaultRealpath;
  const real = resolveReal(path.isAbsolute(file) ? file : path.join(ctx.cwd, file), rp);
  for (const own of [ctx.tmpDir, ctx.stateDir]) if (own && inside(real, resolveReal(own, rp))) return false;
  if (inside(real, PROC) || inside(path.resolve(file), PROC)) return true;
  for (const d of ctx.denyRead) {
    if (!d) continue;
    if (inside(real, resolveReal(d, rp)) || inside(real, path.resolve(d))) return true;
  }
  return false;
}

function readPaths(toolName: string, input: Record<string, unknown>): string[] | null {
  const keys = READ_TOOLS[toolName];
  if (!keys) return null;
  const out: string[] = [];
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v !== "") out.push(v);
  }
  return out;
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** 审批卡片上的命令、路径或网址。 */
function detailOf(input: Record<string, unknown>): { label: string; value: string } | null {
  const pick = (k: string) => (typeof input[k] === "string" && input[k] !== "" ? (input[k] as string) : null);
  const cmd = pick("command");
  if (cmd) return { label: "命令", value: cmd };
  const file = pick("file_path") ?? pick("notebook_path") ?? pick("path");
  if (file) return { label: "路径", value: file };
  const url = pick("url");
  if (url) return { label: "网址", value: url };
  const q = pick("query");
  if (q) return { label: "查询", value: q };
  return null;
}

/**
 * "本会话都允许"要加的规则（m4-spec 5.7）：只留 Bash 的 addRules（allow），目的地一律改成 session；
 * addDirectories、setMode、别的工具的规则都去掉，不然加进来的目录 CLI 会自己放行读写，拒绝读取就被绕过去了。
 */
export function sessionRuleUpdates(suggestions: SdkPermissionUpdate[] | undefined): { updates: SdkPermissionUpdate[]; ruleTexts: string[] } {
  const updates: SdkPermissionUpdate[] = [];
  const ruleTexts: string[] = [];
  for (const s of suggestions ?? []) {
    if (s.type !== "addRules" || s.behavior !== "allow") continue;
    const rules = s.rules.filter((r) => r.toolName === "Bash");
    if (rules.length === 0) continue;
    updates.push({ type: "addRules", rules: rules.map((r) => ({ ...r })), behavior: "allow", destination: "session" });
    for (const r of rules) ruleTexts.push(r.ruleContent ? `Bash(${r.ruleContent})` : "Bash");
  }
  return { updates, ruleTexts };
}

export const APPROVAL_OPTION_IDS = { allow: "allow", allowSession: "allow_session", deny: "deny", denyStop: "deny_stop" } as const;

function requestId(ctx: PermissionContext, nativeId: string): string {
  return `req:claude:${ctx.agentId}:${ctx.generation}:${nativeId}`;
}

export function approvalRequest(
  ctx: PermissionContext,
  nativeId: string,
  toolName: string,
  input: Record<string, unknown>,
  opts: SdkCanUseToolOptions,
): ToolDecision {
  const { updates, ruleTexts } = sessionRuleUpdates(opts.suggestions);
  const detail = detailOf(input);
  const base = opts.title || opts.displayName || toolName;
  const title = clip(detail ? `${base}：${detail.value}` : base, 200);
  const lines: string[] = [];
  if (opts.description && opts.description !== opts.displayName) lines.push(opts.description);
  if (detail) lines.push(`${detail.label}：${detail.value}`);
  if (opts.blockedPath) lines.push(`涉及路径：${opts.blockedPath}`);
  if (opts.decisionReason) lines.push(`原因：${opts.decisionReason}`);
  if (ruleTexts.length) lines.push(`选"本会话都允许"：以后这个会话里 ${ruleTexts.map((t) => `\`${t}\``).join("、")} 都不再问`);
  lines.push(`工具：${toolName}`);
  lines.push(`参数：\n${clip(JSON.stringify(input, null, 2), 4000)}`);
  const options = [
    { id: APPROVAL_OPTION_IDS.allow, label: "允许" },
    ...(updates.length ? [{ id: APPROVAL_OPTION_IDS.allowSession, label: "本会话都允许" }] : []),
    { id: APPROVAL_OPTION_IDS.deny, label: "拒绝" },
    { id: APPROVAL_OPTION_IDS.denyStop, label: "拒绝并停止" },
  ];
  const request: RunnerDriverRequest = {
    id: requestId(ctx, nativeId),
    kind: "agent_approval",
    status: "pending",
    nativeMethod: "can_use_tool",
    nativeParams: {
      toolName,
      input,
      suggestions: opts.suggestions ?? [],
      decisionReason: opts.decisionReason ?? null,
      blockedPath: opts.blockedPath ?? null,
    },
    title,
    body: lines.join("\n"),
    hasFullText: true,
    isBlocking: true,
    options,
    itemNativeId: opts.toolUseID ?? null,
    grantsNetwork: toolName === "WebFetch" || toolName === "WebSearch",
  };
  return {
    action: "ask",
    request,
    answer(response) {
      if (response.kind !== "decision") throw new InvalidResponseError("审批只能选一个选项");
      switch (response.optionId) {
        case APPROVAL_OPTION_IDS.allow:
          return { behavior: "allow", updatedInput: input };
        case APPROVAL_OPTION_IDS.allowSession:
          if (!updates.length) throw new InvalidResponseError(`没有这个选项：${response.optionId}`);
          return { behavior: "allow", updatedInput: input, updatedPermissions: updates };
        case APPROVAL_OPTION_IDS.deny:
          return { behavior: "deny", message: response.reason?.trim() || USER_DENY_MESSAGE };
        case APPROVAL_OPTION_IDS.denyStop:
          return { behavior: "deny", message: response.reason?.trim() || USER_STOP_MESSAGE, interrupt: true };
        default:
          throw new InvalidResponseError(`没有这个选项：${response.optionId}`);
      }
    },
  };
}

interface AskQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: { label: string; description?: string }[];
}

function questionsOf(input: Record<string, unknown>): AskQuestion[] {
  const qs = input.questions;
  if (!Array.isArray(qs)) return [];
  const out: AskQuestion[] = [];
  for (const q of qs) {
    if (typeof q !== "object" || q === null) continue;
    const r = q as Record<string, unknown>;
    if (typeof r.question !== "string") continue;
    const options = Array.isArray(r.options)
      ? r.options
          .filter((o): o is { label: string; description?: unknown } => typeof o === "object" && o !== null && typeof (o as { label?: unknown }).label === "string")
          .map((o) => ({ label: o.label, ...(typeof o.description === "string" ? { description: o.description } : {}) }))
      : undefined;
    out.push({
      question: r.question,
      ...(typeof r.header === "string" ? { header: r.header } : {}),
      multiSelect: r.multiSelect === true,
      ...(options ? { options } : {}),
    });
  }
  return out;
}

/** 多选题按行列了几个选项时，按 SDK 的要求用 ", " 连起来（claude 验证 4.9）；别的原样。 */
export function normalizeAnswer(q: AskQuestion, text: string): string {
  if (!q.multiSelect || !q.options?.length) return text;
  const parts = text
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const labels = new Set(q.options.map((o) => o.label));
  if (parts.length > 1 && parts.every((p) => labels.has(p))) return parts.join(", ");
  return text;
}

/** AskUserQuestion → agent_question（m4-spec 5.7），照 Codex 的 requestUserInput 处理。 */
function questionRequest(ctx: PermissionContext, nativeId: string, input: Record<string, unknown>, opts: SdkCanUseToolOptions): ToolDecision {
  const qs = questionsOf(input).slice(0, 4);
  const single = qs.length === 1 ? qs[0] : undefined;
  const options = single?.options?.length && !single.multiSelect ? single.options.map((o, i) => ({ id: `opt:${i}`, label: o.label })) : [];
  const body = qs
    .map((q, i) => {
      const num = qs.length > 1 ? `q${i}. ` : "";
      const head = q.header ? `【${q.header}】` : "";
      const multi = q.multiSelect ? "（可多选，用 \", \" 隔开）" : "";
      const opts = q.options?.length ? `\n${q.options.map((o) => `- ${o.label}${o.description ? `：${o.description}` : ""}`).join("\n")}` : "";
      return `${num}${head}${q.question}${multi}${opts}`;
    })
    .join("\n\n");
  const request: RunnerDriverRequest = {
    id: requestId(ctx, nativeId),
    kind: "agent_question",
    status: "pending",
    nativeMethod: "can_use_tool",
    nativeParams: { toolName: ASK_USER_QUESTION, input },
    title: qs[0]?.header || "Agent 提问",
    body,
    hasFullText: qs.length > 0 && qs.every((q) => q.question.trim() !== ""),
    isBlocking: true,
    options,
    itemNativeId: opts.toolUseID ?? null,
    grantsNetwork: false,
  };
  return {
    action: "ask",
    request,
    answer(response) {
      const answers: Record<string, string> = {};
      if (response.kind === "decision") {
        const opt = options.find((o) => o.id === response.optionId);
        if (!single || !opt) throw new InvalidResponseError(`没有这个选项：${response.optionId}`);
        answers[single.question] = opt.label;
      } else {
        qs.forEach((q, i) => {
          const a = response.answers?.[`q${i}`] ?? response.answers?.[q.question] ?? response.text;
          answers[q.question] = normalizeAnswer(q, a);
        });
      }
      // 按问题原文放进 updatedInput.answers（claude 验证 4.9）。
      return { behavior: "allow", updatedInput: { ...input, answers } };
    },
  };
}

/**
 * canUseTool 的决定（m4-spec 3.3）。`nativeId` 是请求的原生编号（一般是 toolUseID）。
 * 完全访问时 CLI 只为 AskUserQuestion 这类必须问人的工具调它；真调到别的，也照样进收件箱。
 */
export function decideToolUse(
  ctx: PermissionContext,
  nativeId: string,
  toolName: string,
  input: Record<string, unknown>,
  opts: SdkCanUseToolOptions,
): ToolDecision {
  if (toolName === ASK_USER_QUESTION) return questionRequest(ctx, nativeId, input, opts);
  const paths = readPaths(toolName, input);
  if (paths) {
    if (paths.some((p) => isReadDenied(ctx, p))) return { action: "deny", result: { behavior: "deny", message: DENY_READ_MESSAGE } };
    return { action: "allow", result: { behavior: "allow", updatedInput: input } };
  }
  if (ctx.preset === "read_only") return { action: "deny", result: { behavior: "deny", message: READ_ONLY_DENY_MESSAGE } };
  return approvalRequest(ctx, nativeId, toolName, input, opts);
}
