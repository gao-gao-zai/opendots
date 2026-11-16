// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Dot 模型：用 pi-ai 自带的 faux provider，按脚本回复，不调用任何真实模型。
// 场景测试把 `resolveModel` 和 `streamSimple` 注入 DotRuntime。
//
// 脚本按 Dot 分（m2-spec 9.1）：`faux.for(dotId).call(...)` 只给这个 Dot 的请求用。
// 认 Dot 只看请求的系统提示词（开头那条 system 消息）里"你的角色"那一行，用 ROLE_LINE_RE 取编号；
// 不按"提示词里出现了哪个编号"认：名册里有好几个 Dot 的编号。
// 场景里知道有哪些 Dot（`useDots`）时，先按每个 Dot 的 roleLine(dot) 原样比对，取最先出现的那个：
// 名字里带换行、名字里伪造了"」（dot_…）。"时 ROLE_LINE_RE（逐行匹配）会认错，原样比对不会；比对不上再用 ROLE_LINE_RE。
// 每次请求先取这个 Dot 自己的脚本，没有就取共用队列（`faux.script(...)`，M1 的写法），再没有就用 fallback。
// 认不出 Dot 的请求直接取共用队列。
//
// 里程碑 3（m3-spec 10.1）的增量，压缩运行时（D 块）和场景 75–85 要用：
// - 认请求的种类（requestKind）：按请求里最后一批消息的信封条目认出"存记忆那一轮"（kind=compaction_flush）和
//   沿用前缀的摘要请求（kind=compaction_request）；序列化办法的摘要请求（照 pi：唯一一条用户消息以 <conversation> 开头）
//   另认。三种请求各有自己的脚本队列（onFlush、onSummary），不占正常批次的队列，测试不用数第几次请求。
// - 脚本化的用量（withUsage、usage 函数）：输入、输出、缓存读写按脚本给，触发点能精确命中；fauxContextOverflow
//   （供应商报"上下文超长"）、fauxSilentOverflow（停止原因 stop、没有报错，读数超过窗口）。
// - 每次请求的完整负载（payloads）：模型、消息（含系统提示词和工具集）、选项，场景据此逐字节比较前缀（prefixMismatch）。
// - 序列化办法的摘要请求的系统提示词里没有"你的角色"那一行，按请求选项里的 sessionId 认 Dot（useSessions）。
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getInitialSystemMessage,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, AssistantMessageEventStream, Message, Model, SimpleStreamOptions, TranscriptContext, Usage } from "@earendil-works/pi-ai";
import type { Dot } from "@opendots/contracts";
import { ROLE_LINE_RE, roleLine } from "@opendots/server";
import { envelopeItems } from "./envelope.ts";
import type { EnvelopeItem } from "./envelope.ts";

export { fauxAssistantMessage, fauxText, fauxToolCall };

/** 一步脚本：固定的回复，或者看了请求内容再决定的回复。 */
export type DotStep = AssistantMessage | ((ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>);

/** 脚本用完时的回复。 */
export type DotFallback = (ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>;

interface Waiter {
  n: number;
  /** 只数这个 Dot 的请求；undefined 数全部。 */
  dotId: string | undefined;
  resolve: (ctx: TranscriptContext) => void;
}

/** 这次请求选好的那一步，跟着请求的选项一起传到 faux provider（不靠两边排队的先后配对）。 */
const STEP = Symbol("opendots.faux.step");

/** 认 Dot 时要知道的几项。 */
export type KnownDot = Pick<Dot, "id" | "name" | "role">;

/**
 * 认出请求属于哪个 Dot：只看系统提示词里"你的角色"那一行。
 * 给了 dots 时，先找哪个 Dot 的 roleLine(dot) 原样出现在某一行的开头，取最先出现的那个（同一个位置取长的）；
 * 都比对不上（或者没给 dots）时用 ROLE_LINE_RE 的第 1 组。没有系统提示词、或者没有这一行时返回 null。
 * 序列化办法的摘要请求（系统提示词是 pi 的摘要提示词）认不出，FauxDotModel 再按请求选项里的 sessionId 认。
 */
export function requestDotId(ctx: TranscriptContext, dots: readonly KnownDot[] = []): string | null {
  const sys = getInitialSystemMessage(ctx.messages);
  if (!sys) return null;
  const text = getSystemMessageText(sys);
  let best: { id: string; at: number; len: number } | null = null;
  for (const d of dots) {
    const line = roleLine(d);
    for (let at = text.indexOf(line); at >= 0; at = text.indexOf(line, at + 1)) {
      if (at > 0 && text[at - 1] !== "\n") continue;
      // 同一个位置上有两个 Dot 都对得上（一个的名字是另一个的名字加上伪造的编号）时取长的那个：短的只是它的开头。
      if (!best || at < best.at || (at === best.at && line.length > best.len)) best = { id: d.id, at, len: line.length };
      break;
    }
  }
  if (best) return best.id;
  return ROLE_LINE_RE.exec(text)?.[1] ?? null;
}

// ---------- 请求的种类（m3-spec 10.1） ----------

/**
 * 一次模型请求是哪一种：
 * - `batch`：平常的一轮（送一批投递，或者工具结果之后接着请求）。
 * - `memory_flush`：压缩前存记忆那一轮（7.4）里的请求：最后一批是 kind=compaction_flush 的平台通知，之后只有这一轮的工具调用和结果。
 * - `summary_in_prefix`：沿用前缀的摘要请求（7.5）：最后一批是 kind=compaction_request 的平台通知。
 * - `summary_serialized`：序列化办法的摘要请求（7.5、7.9，照 pi）：除了系统提示词只有一条用户消息，以 `<conversation>` 开头。
 */
export type FauxRequestKind = "batch" | "memory_flush" | "summary_in_prefix" | "summary_serialized";

/** 存记忆那一轮的平台通知、摘要请求的平台通知用的信封条目种类（m3-spec 8.4）。 */
export const FLUSH_ITEM_KIND = "compaction_flush";
export const SUMMARY_REQUEST_ITEM_KIND = "compaction_request";

/** 一条消息的文字：system 消息按 pi 的写法取（可能分节），其余同 textOf。 */
export function messageText(m: Message | undefined): string {
  if (!m) return "";
  if (m.role === "system") return getSystemMessageText(m);
  return textOf(m);
}

/** 最后一批（user 或 system 角色的消息，不算开头的系统提示词）在消息里的下标；没有返回 -1。 */
export function lastBatchIndex(ctx: TranscriptContext): number {
  const sys = getInitialSystemMessage(ctx.messages);
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i]!;
    if (m === sys) continue;
    if (m.role === "user" || m.role === "system") return i;
  }
  return -1;
}

/** 最后一批里的信封条目（拆不出条目时为空）。 */
export function lastBatchItems(ctx: TranscriptContext): EnvelopeItem[] {
  const i = lastBatchIndex(ctx);
  return i < 0 ? [] : envelopeItems(messageText(ctx.messages[i]));
}

function hasToolCall(m: Message): boolean {
  return m.role === "assistant" && m.content.some((b) => b.type === "toolCall");
}

const BATCH_HEADER = /^<<od:([A-Za-z0-9]+):batch /;

/**
 * 一批消息里平台自己写的条目的种类：只认这一批真正的 nonce（开头的批次标记里的；没有批次标记时是第一项的）
 * 而且 source=platform 的项。source=user 的正文不转义（m3-spec 6.1），用户在话里写一个
 * `<<od:x:item source=platform kind=compaction_request>>` 也冒充不了平台的通知（nonce 对不上；nonce 是每个会话随机的，用户看不到）。
 */
function platformItemKinds(text: string): Set<string> {
  const items = envelopeItems(text);
  const nonce = BATCH_HEADER.exec(text)?.[1] ?? items[0]?.nonce;
  return new Set(items.filter((x) => x.nonce === nonce && x.source === "platform").map((x) => x.kind));
}

/**
 * 认出请求的种类（见 FauxRequestKind）。存记忆那一轮的认法："最后一批里有平台的存记忆通知，而且它之后只有带工具调用的助手消息和工具结果"
 * （这一轮还没结束）。存记忆那一轮结束以后（最后一条助手消息不调工具），压缩失败、Dot 在旧会话上接着请求时，
 * 最后一批可能还是那条通知，这时算 batch，不会被当成存记忆那一轮再取一次存记忆的脚本。
 *
 * **只看上下文分不清的一种情况：** 存记忆那一轮被截停（m3-spec 7.4，请求或工具调用次数到了上限，`agent.abort()` 补齐悬着的工具结果），
 * 接着压缩失败、`resume=true` 的 Dot 在旧会话上 `continue()`（7.8）。这次请求是平常的工作，上下文却和存记忆那一轮中途的请求一模一样
 * （最后一批是存记忆的通知，后面只有工具调用和工具结果），这里会认成 `memory_flush`。写这种场景（80、83、84）时用
 * `FauxDotModel.kindOverride` 改认法（比如在 `dot.compaction.fail` 之后把 memory_flush 改成 batch）。
 */
export function requestKind(ctx: TranscriptContext): FauxRequestKind {
  const sys = getInitialSystemMessage(ctx.messages);
  const rest = ctx.messages.filter((m) => m !== sys);
  if (rest.length === 1 && rest[0]!.role === "user" && messageText(rest[0]).startsWith("<conversation>")) return "summary_serialized";
  const i = lastBatchIndex(ctx);
  if (i < 0) return "batch";
  const tail = ctx.messages.slice(i + 1);
  if (!tail.every((m) => m.role === "toolResult" || hasToolCall(m))) return "batch";
  const kinds = platformItemKinds(messageText(ctx.messages[i]));
  if (kinds.has(SUMMARY_REQUEST_ITEM_KIND)) return "summary_in_prefix";
  if (kinds.has(FLUSH_ITEM_KIND)) return "memory_flush";
  return "batch";
}

/** 是不是摘要请求（两种办法都算）。 */
export function isSummaryKind(kind: FauxRequestKind): boolean {
  return kind === "summary_in_prefix" || kind === "summary_serialized";
}

// ---------- 脚本化的用量（m3-spec 10.1） ----------

/**
 * 脚本给的用量。没写的：input、cacheRead、cacheWrite 记 0，output 用 faux provider 按回复文字的估算，
 * totalTokens 是四项之和（runtime 的 usageTokens 先看它）。花费一律 0，由 runtime 按模型单价算（costOf）。
 */
export interface ScriptedUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
}

/** 算用量时能看到的：这次请求的上下文、种类和认出的 Dot。 */
export interface UsageRequest {
  ctx: TranscriptContext;
  kind: FauxRequestKind;
  dotId: string | null;
}

/** 固定的用量，或者看了请求再定（返回 null / undefined 用 faux provider 自己的估算）。 */
export type UsageSpec = ScriptedUsage | ((req: UsageRequest) => ScriptedUsage | null | undefined);

const STEP_USAGE = new WeakMap<object, UsageSpec>();

/**
 * 给一步脚本指定用量（优先于 FauxDotScript.usage、FauxDotModel.usage）。返回的就是这一步本身（固定的回复）或者包了一层的函数，
 * 照常放进 script / onFlush / onSummary。同一条固定回复对象只能带一种用量（后给的覆盖先给的）。
 */
export function withUsage(step: DotStep, usage: UsageSpec): DotStep {
  const target: DotStep = typeof step === "function" ? (ctx: TranscriptContext) => step(ctx) : step;
  STEP_USAGE.set(target, usage);
  return target;
}

/** 这一步带的用量（withUsage 给的）。 */
export function usageOfStep(step: DotStep): UsageSpec | undefined {
  return STEP_USAGE.get(step);
}

/** 按脚本的用量改写 faux provider 估的用量（见 ScriptedUsage）。 */
export function scriptedUsage(u: ScriptedUsage, estimate: Usage | undefined): Usage {
  const input = u.input ?? 0;
  const output = u.output ?? estimate?.output ?? 0;
  const cacheRead = u.cacheRead ?? 0;
  const cacheWrite = u.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: u.totalTokens ?? input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function resolveUsage(spec: UsageSpec, req: UsageRequest): ScriptedUsage | null {
  return (typeof spec === "function" ? spec(req) : spec) ?? null;
}

/** 把 faux provider 的流转发一遍，结束时（done / error）按脚本改写用量。只在这次请求带了用量时才包这一层。 */
function patchUsage(inner: AssistantMessageEventStream, spec: UsageSpec, req: UsageRequest): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  let fixed: AssistantMessage | null = null;
  const fix = (m: AssistantMessage): AssistantMessage => {
    if (fixed) return fixed;
    const u = resolveUsage(spec, req);
    fixed = u ? { ...m, usage: scriptedUsage(u, m.usage) } : m;
    return fixed;
  };
  void (async () => {
    for await (const ev of inner) {
      if (ev.type === "done") out.push({ ...ev, message: fix(ev.message) });
      else if (ev.type === "error") out.push({ ...ev, error: fix(ev.error) });
      else out.push(ev);
    }
    out.end(fix(await inner.result()));
  })().catch((err: unknown) => {
    const msg = fauxAssistantMessage([], { stopReason: "error", errorMessage: `FauxDotModel 改写用量出错：${String(err)}` });
    out.push({ type: "error", reason: "error", error: msg });
    out.end(msg);
  });
  return out;
}

// ---------- 常用的回复（m3-spec 10.1） ----------

/** 供应商报"上下文超长"（pi-ai 的 isContextOverflow 认得这句，Anthropic 的原文）。 */
export function fauxContextOverflow(tokens = 213_462, maximum = 200_000): AssistantMessage {
  return fauxAssistantMessage([], { stopReason: "error", errorMessage: `prompt is too long: ${tokens} tokens > ${maximum} maximum` });
}

/**
 * 静默超长（m3-spec 7.9 第 3 种）：供应商没报错，停止原因 stop，读数（输入 + 缓存读取）比窗口大。
 * contextWindow 是 Dot 实际用的窗口（模型的，或者 Dot 的 ModelRef.contextWindow 覆盖值）。
 */
export function fauxSilentOverflow(contextWindow: number, reply: string | AssistantMessage = "好的。"): DotStep {
  const msg = typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
  return withUsage(msg, { input: contextWindow + 1, output: 1 });
}

/** 一般的供应商报错（不是上下文超长）。 */
export function fauxProviderError(message = "upstream connect error: 503 Service Unavailable"): AssistantMessage {
  return fauxAssistantMessage([], { stopReason: "error", errorMessage: message });
}

/** 文字为空的回复（摘要请求按"摘要是空的"算失败，7.5 第 3 步）。 */
export function fauxEmptyReply(): AssistantMessage {
  return fauxAssistantMessage([]);
}

/** 停止原因 length 的回复（摘要请求按"到了输出上限"算失败）。 */
export function fauxLengthCut(text = "## Goal\n写到一半"): AssistantMessage {
  return fauxAssistantMessage(text, { stopReason: "length" });
}

/** 摘要请求里调了工具（7.5 第 3 步算失败）。 */
export function fauxSummaryCallsTool(tool = "memory_search", args: Parameters<typeof fauxToolCall>[1] = { query: "部署流程" }): AssistantMessage {
  return fauxAssistantMessage(fauxToolCall(tool, args));
}

/** 摘要的各节标题（照 pi 的格式，m3-spec 7.5），保留英文。 */
export const FAUX_SUMMARY_HEADINGS = [
  "## Goal",
  "## Constraints & Preferences",
  "## Progress",
  "### Done",
  "### In Progress",
  "### Blocked",
  "## Key Decisions",
  "## Next Steps",
  "## Critical Context",
] as const;

export interface FauxSummaryOptions {
  /** Goal 一节的正文；默认"帮用户管项目。"。 */
  goal?: string;
  /** Critical Context 一节的正文（比如测试要找的记号）。 */
  extra?: string;
}

/** 一段格式固定的中文摘要（六节齐全）。 */
export function fauxSummaryText(opts: FauxSummaryOptions = {}): string {
  return [
    "## Goal",
    opts.goal ?? "帮用户管项目。",
    "",
    "## Constraints & Preferences",
    "- 用户说过：提交信息用中文。",
    "",
    "## Progress",
    "### Done",
    "- 看过了项目的情况。",
    "",
    "### In Progress",
    "- （没有）",
    "",
    "### Blocked",
    "- （没有）",
    "",
    "## Key Decisions",
    "- （没有）",
    "",
    "## Next Steps",
    "- 等用户的下一条消息。",
    "",
    "## Critical Context",
    opts.extra ?? "- （没有）",
  ].join("\n");
}

/** 摘要请求的正常回复。 */
export function fauxSummary(opts: FauxSummaryOptions = {}): AssistantMessage {
  return fauxAssistantMessage(fauxSummaryText(opts));
}

/** 工具调用的写法（call、flushWith 用）。 */
export interface FauxCall {
  tool: string;
  args: Parameters<typeof fauxToolCall>[1];
}

/**
 * 存记忆那一轮的脚本（m3-spec 7.4）：按顺序调这些工具，最后回一句话结束这一轮。
 * 默认每个调用单独一次请求；oneMessage 时所有调用放在同一条回复里（一次请求）。
 */
export function flushSteps(calls: readonly FauxCall[], opts: { reply?: string; oneMessage?: boolean } = {}): DotStep[] {
  const steps: DotStep[] = opts.oneMessage
    ? calls.length > 0
      ? [fauxAssistantMessage(calls.map((c) => fauxToolCall(c.tool, c.args)))]
      : []
    : calls.map((c) => fauxAssistantMessage(fauxToolCall(c.tool, c.args)));
  steps.push(fauxAssistantMessage(opts.reply ?? "已经存好了。"));
  return steps;
}

// ---------- 请求的完整负载（m3-spec 10.1） ----------

/** 一次模型请求的完整负载：模型、消息（含开头的系统提示词和其中的工具集）、选项。 */
export interface FauxRequest {
  /** 第几次请求（所有 Dot 一起数，从 1 起）。 */
  n: number;
  dotId: string | null;
  kind: FauxRequestKind;
  model: { id: string; provider: string; api: string };
  /** 请求的上下文（深拷贝，和 FauxDotModel.requests 里的是同一份）。 */
  context: TranscriptContext;
  /** 请求的选项：去掉 signal、函数和 symbol 键（这些不会发到供应商），其余深拷贝。 */
  options: Record<string, unknown>;
}

function payloadOptions(o: SimpleStreamOptions | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!o) return out;
  for (const [k, v] of Object.entries(o)) {
    if (k === "signal" || v === undefined || typeof v === "function") continue;
    try {
      out[k] = structuredClone(v);
    } catch {
      out[k] = String(v);
    }
  }
  return out;
}

function omit(o: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
}

/**
 * 负载的 JSON（逐字节比较用）。dropTrailing：去掉末尾几条消息；omitOptions：不比的选项（比如摘要请求有意多出的 disableContinuation）。
 */
export function requestPayloadJson(r: FauxRequest, opts: { dropTrailing?: number; omitOptions?: readonly string[] } = {}): string {
  const msgs = r.context.messages;
  const keep = msgs.slice(0, Math.max(0, msgs.length - (opts.dropTrailing ?? 0)));
  return JSON.stringify({ model: r.model, messages: keep, options: omit(r.options, opts.omitOptions ?? []) });
}

/** 两段文字第一处不同的位置附近（报错用）。 */
function firstDiff(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 60);
  return `第 ${i} 个字符起不同：\n  前：${JSON.stringify(a.slice(from, i + 80))}\n  后：${JSON.stringify(b.slice(from, i + 80))}`;
}

/**
 * 后一次请求是不是"在前一次请求后面只多了消息"（m3-spec 6.5、场景 75）：模型、选项（去掉 omitOptions，默认
 * disableContinuation）一样，前一次的每条消息（含开头的系统提示词和工具集）逐字节一样地出现在后一次的开头，后一次至少多一条。
 * 一样返回 null，不一样返回第一处不同的说明。
 */
export function prefixMismatch(earlier: FauxRequest, later: FauxRequest, opts: { omitOptions?: readonly string[] } = {}): string | null {
  const omitKeys = opts.omitOptions ?? ["disableContinuation"];
  const ma = JSON.stringify(earlier.model);
  const mb = JSON.stringify(later.model);
  if (ma !== mb) return `模型不同：${firstDiff(ma, mb)}`;
  const oa = JSON.stringify(omit(earlier.options, omitKeys));
  const ob = JSON.stringify(omit(later.options, omitKeys));
  if (oa !== ob) return `选项不同：${firstDiff(oa, ob)}`;
  const a = earlier.context.messages;
  const b = later.context.messages;
  if (b.length <= a.length) return `后一次请求只有 ${b.length} 条消息，前一次有 ${a.length} 条`;
  for (let i = 0; i < a.length; i++) {
    const x = JSON.stringify(a[i]);
    const y = JSON.stringify(b[i]);
    if (x !== y) return `第 ${i} 条消息（${a[i]!.role}）不同：${firstDiff(x, y)}`;
  }
  return null;
}

// ---------- 脚本队列 ----------

type QueueName = "batch" | "flush" | "summary";

function queueOf(kind: FauxRequestKind): QueueName {
  if (kind === "memory_flush") return "flush";
  if (isSummaryKind(kind)) return "summary";
  return "batch";
}

/**
 * 一个脚本队列：先进先出。共用队列和每个 Dot 的队列都是它。
 * 平常的请求、存记忆那一轮、摘要请求各有一个队列（m3-spec 10.1）：存记忆那一轮只取 onFlush 的，摘要请求只取 onSummary 的，
 * 都不占 script / say / call 的队列。
 */
abstract class StepQueue {
  private readonly queues: Record<QueueName, DotStep[]> = { batch: [], flush: [], summary: [] };

  /** 追加平常请求的脚本。 */
  script(...steps: DotStep[]): this {
    this.queues.batch.push(...steps);
    return this;
  }

  /** 回一句话。 */
  say(text: string): this {
    return this.script(fauxAssistantMessage(text));
  }

  /** 调一个或几个工具（同一条回复里）。 */
  call(...calls: FauxCall[]): this {
    return this.script(fauxAssistantMessage(calls.map((c) => fauxToolCall(c.tool, c.args))));
  }

  /** 追加存记忆那一轮（kind=compaction_flush）的脚本：这一轮里的每次请求各取一步。 */
  onFlush(...steps: DotStep[]): this {
    this.queues.flush.push(...steps);
    return this;
  }

  /** 存记忆那一轮：按顺序调这些工具，最后回一句话（flushSteps）。 */
  flushWith(calls: readonly FauxCall[], opts: { reply?: string; oneMessage?: boolean } = {}): this {
    return this.onFlush(...flushSteps(calls, opts));
  }

  /** 追加摘要请求（kind=compaction_request 和序列化办法）的脚本：每次摘要请求取一步。 */
  onSummary(...steps: DotStep[]): this {
    this.queues.summary.push(...steps);
    return this;
  }

  /** 内部用：取出这种请求的下一步。 */
  takeStep(kind: FauxRequestKind = "batch"): DotStep | undefined {
    return this.queues[queueOf(kind)].shift();
  }

  /** 这个队列里还没用掉的步数（三种加起来）。 */
  protected ownPending(): number {
    return this.queues.batch.length + this.queues.flush.length + this.queues.summary.length;
  }
}

/** 某一个 Dot 的脚本（`faux.for(dotId)`）。 */
export class FauxDotScript extends StepQueue {
  readonly dotId: string;
  private readonly owner: FauxDotModel;
  /** 这个 Dot 自己的脚本和共用队列都用完时的回复；null 用 FauxDotModel 的 fallback。 */
  fallback: DotFallback | null = null;
  /** 存记忆那一轮的脚本用完时的回复；null 用 FauxDotModel 的 flushFallback。 */
  flushFallback: DotFallback | null = null;
  /** 摘要请求的脚本用完时的回复；null 用 FauxDotModel 的 summaryFallback。 */
  summaryFallback: DotFallback | null = null;
  /** 这个 Dot 每次请求的用量（步骤上 withUsage 给的优先）；null 用 FauxDotModel 的 usage。 */
  usage: UsageSpec | null = null;

  constructor(owner: FauxDotModel, dotId: string) {
    super();
    this.owner = owner;
    this.dotId = dotId;
  }

  pending(): number {
    return this.ownPending();
  }

  /** 这个 Dot 的模型请求（按顺序，三种都算）。 */
  get requests(): TranscriptContext[] {
    return this.owner.requestsOf(this.dotId);
  }

  /** 这个 Dot 的请求的完整负载（按顺序）。 */
  get payloads(): FauxRequest[] {
    return this.owner.payloads.filter((p) => p.dotId === this.dotId);
  }

  /** 这个 Dot 某种请求的完整负载。 */
  payloadsOf(kind: FauxRequestKind): FauxRequest[] {
    return this.payloads.filter((p) => p.kind === kind);
  }

  /** 等到这个 Dot 的第 n 次模型请求（从 1 数），不轮询。 */
  waitRequest(n: number): Promise<TranscriptContext> {
    return this.owner.waitRequestOf(this.dotId, n);
  }

  /** 这个 Dot 最近一次请求里最后一条消息的文字。 */
  lastInputText(): string {
    return lastMessageText(this.requests.at(-1));
  }
}

export interface FauxDotModelOptions {
  /**
   * 每百万 token 的价格（美元），Dot 自己的日花费用（m2-spec 3.7、场景 67）；不给时用 faux provider 默认的模型，全是 0。
   * cacheRead、cacheWrite 不写时按 input 的价算（和 FauxInfoModel 一样：请求带 sessionId 时 faux provider 把输入 token
   * 全记成缓存读、缓存写）。
   */
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /**
   * 模型编号，不给时只有 faux-1。给了几个时，Dot 的 ModelRef.modelId 是其中哪个就用哪个（不认识的用第一个），
   * 对话里那条回复的模型就显示成这个编号；演示实例（e2e/demo-ui.ts）用它显示像样的模型名。价格（cost）每个都一样。
   */
  modelIds?: string[];
  /** 模型的上下文窗口，默认 128000（只想改一个 Dot 的，用它的 ModelRef.contextWindow）。 */
  contextWindow?: number;
  /**
   * 模型的兼容性开关，原样并进 resolveModel 返回的模型的 compat。比如 `{ supportsMidConvoSystemMessages: true }`：
   * 只含平台通知的批次走 system 角色（m1-spec 3.4；场景 72 用来核对"带档案的批次是 user 角色"）。
   */
  compat?: Record<string, unknown>;
}

export class FauxDotModel extends StepQueue {
  private readonly faux;
  private readonly models = createModels();
  private readonly compat: Record<string, unknown> | null;
  /** 每次模型请求收到的上下文（按顺序）。 */
  readonly requests: TranscriptContext[] = [];
  /** 每次请求认出的 Dot，和 requests 一一对应；认不出为 null。 */
  readonly requestDots: (string | null)[] = [];
  /** 每次请求的种类，和 requests 一一对应（m3-spec 10.1）。 */
  readonly requestKinds: FauxRequestKind[] = [];
  /** 每次请求的完整负载，和 requests 一一对应（m3-spec 10.1）。 */
  readonly payloads: FauxRequest[] = [];
  private readonly perDot = new Map<string, FauxDotScript>();
  private readonly waiters: Waiter[] = [];
  private knownDots: () => readonly KnownDot[] = () => [];
  private sessionDot: (sessionId: string) => string | null = () => null;
  /** 脚本用完时的回复；默认一句普通的文字，不调工具，这一轮就结束了。 */
  fallback: DotFallback = () => fauxAssistantMessage("好的。");
  /** 存记忆那一轮的脚本用完时的回复：默认"没有要存的"，这一轮就结束了（m3-spec 7.4）。 */
  flushFallback: DotFallback = () => fauxAssistantMessage("没有要存的。");
  /** 摘要请求的脚本用完时的回复：默认一段六节齐全的摘要（fauxSummary）。 */
  summaryFallback: DotFallback = () => fauxSummary();
  /** 每次请求的用量（步骤上 withUsage 给的、FauxDotScript.usage 优先）；null 用 faux provider 自己的估算。 */
  usage: UsageSpec | null = null;
  /**
   * 改请求种类的认法（requestKind 只看上下文，有一种情况分不清，见它的说明）：返回 null / undefined 用 requestKind 认的。
   * 认出的种类决定取哪个脚本队列，也记进 requestKinds、payloads。
   */
  kindOverride: ((req: UsageRequest) => FauxRequestKind | null | undefined) | null = null;

  constructor(opts: FauxDotModelOptions = {}) {
    super();
    const c = opts.cost;
    const ids = opts.modelIds?.length ? opts.modelIds : null;
    this.compat = opts.compat ?? null;
    // 定价的模型沿用默认模型的编号（场景里 Dot 的 ModelRef 是 faux-1），只是价格不同。
    this.faux =
      c || ids || opts.contextWindow !== undefined
        ? fauxProvider({
            models: (ids ?? ["faux-1"]).map((id) => ({
              id,
              ...(c ? { cost: { input: c.input, output: c.output, cacheRead: c.cacheRead ?? c.input, cacheWrite: c.cacheWrite ?? c.input } } : {}),
              contextWindow: opts.contextWindow ?? 128_000,
            })),
          })
        : fauxProvider();
    this.models.setProvider(this.faux.provider);
  }

  get model(): Model<string> {
    return this.faux.getModel();
  }

  /** 告诉它场景里有哪些 Dot（Scenario 建好服务后调用；重启后换成新服务的）：认 Dot 时先按 roleLine 原样比对。 */
  useDots(dots: () => readonly KnownDot[]): void {
    this.knownDots = dots;
  }

  /**
   * 告诉它怎么按 DotSession 编号找 Dot（Scenario 建好服务后调用）：系统提示词里认不出 Dot 的请求
   * （序列化办法的摘要请求）按请求选项里的 sessionId 认。
   */
  useSessions(lookup: (sessionId: string) => string | null): void {
    this.sessionDot = lookup;
  }

  /** 读不出场景里的 Dot（服务正在停、库已经关了）时不按名字比对，退回 ROLE_LINE_RE。 */
  private dotsForMatch(): readonly KnownDot[] {
    try {
      return this.knownDots();
    } catch {
      return [];
    }
  }

  private dotOfSession(sessionId: string | undefined): string | null {
    if (!sessionId) return null;
    try {
      return this.sessionDot(sessionId);
    } catch {
      return null;
    }
  }

  /** 某个 Dot 的脚本队列；同一个编号每次拿到的是同一个。 */
  for(dotId: string): FauxDotScript {
    let q = this.perDot.get(dotId);
    if (!q) {
      q = new FauxDotScript(this, dotId);
      this.perDot.set(dotId, q);
    }
    return q;
  }

  /** 注入 DotRuntimeDeps.resolveModel。 */
  readonly resolveModel = async (ref?: { modelId: string }): Promise<{ model: Model<any>; apiKey?: string }> => {
    const model = (ref ? this.faux.getModel(ref.modelId) : undefined) ?? this.faux.getModel();
    const compat = this.compat ? { ...(model as { compat?: object }).compat, ...this.compat } : null;
    return { model: compat ? ({ ...model, compat } as Model<any>) : model, apiKey: "faux" };
  };

  /** 注入 DotRuntimeDeps.streamSimple。 */
  readonly streamSimple: StreamFn = (model, context, options) => {
    const dotId = requestDotId(context, this.dotsForMatch()) ?? this.dotOfSession(options?.sessionId);
    const guessed = requestKind(context);
    const kind = this.kindOverride?.({ ctx: context, kind: guessed, dotId }) ?? guessed;
    const clone = structuredClone(context);
    this.requests.push(clone);
    this.requestDots.push(dotId);
    this.requestKinds.push(kind);
    this.payloads.push({
      n: this.requests.length,
      dotId,
      kind,
      model: { id: model.id, provider: model.provider, api: model.api },
      context: clone,
      options: payloadOptions(options),
    });
    this.wakeWaiters();
    // 在请求发出的这一刻就选定这一步（和 M1 一样：之后再追加的脚本留给下一次请求）。
    const own = dotId === null ? undefined : this.perDot.get(dotId);
    const step: DotStep = own?.takeStep(kind) ?? this.takeStep(kind) ?? ((ctx) => this.fallbackOf(own, kind)(ctx));
    const usage = usageOfStep(step) ?? own?.usage ?? this.usage;
    // faux provider 的队列里每次放一个同样的"转发"步骤，真正的那一步跟着这次请求的选项走：
    // 两个 Dot 的请求同时在途时，provider 取队列的先后和这里不一致也不会配错。
    this.faux.appendResponses([(ctx, opts) => runStep((opts as Record<symbol, unknown> | undefined)?.[STEP] as DotStep | undefined, ctx)]);
    const opts = { ...options, [STEP]: step };
    const stream = this.models.streamSimple(model, context, opts);
    // 只在这次请求带了用量时才多包一层（不改其他场景的时序）。
    return usage ? patchUsage(stream, usage, { ctx: clone, kind, dotId }) : stream;
  };

  private fallbackOf(own: FauxDotScript | undefined, kind: FauxRequestKind): DotFallback {
    if (kind === "memory_flush") return own?.flushFallback ?? this.flushFallback;
    if (isSummaryKind(kind)) return own?.summaryFallback ?? this.summaryFallback;
    return own?.fallback ?? this.fallback;
  }

  /** 还没用掉的脚本步数：共用队列加上每个 Dot 的队列。只看某个 Dot 的用 `for(dotId).pending()`。 */
  pending(): number {
    let n = this.ownPending();
    for (const q of this.perDot.values()) n += q.pending();
    return n;
  }

  /** 等到第 n 次模型请求（从 1 数，所有 Dot 一起数），不轮询。 */
  waitRequest(n: number): Promise<TranscriptContext> {
    return this.waitFor(undefined, n);
  }

  /** 最近一次请求里最后一条用户/工具结果消息的文字。 */
  lastInputText(): string {
    return lastMessageText(this.requests.at(-1));
  }

  /** 某个 Dot 的模型请求（按顺序）。 */
  requestsOf(dotId: string): TranscriptContext[] {
    return this.requests.filter((_, i) => this.requestDots[i] === dotId);
  }

  /** 某种请求的完整负载（可只看某个 Dot 的）。 */
  payloadsOf(kind: FauxRequestKind, dotId?: string): FauxRequest[] {
    return this.payloads.filter((p) => p.kind === kind && (dotId === undefined || p.dotId === dotId));
  }

  /** 等到某个 Dot 的第 n 次模型请求。 */
  waitRequestOf(dotId: string, n: number): Promise<TranscriptContext> {
    return this.waitFor(dotId, n);
  }

  private waitFor(dotId: string | undefined, n: number): Promise<TranscriptContext> {
    const ctx = this.nth(dotId, n);
    if (ctx) return Promise.resolve(ctx);
    return new Promise((resolve) => this.waiters.push({ n, dotId, resolve }));
  }

  private nth(dotId: string | undefined, n: number): TranscriptContext | undefined {
    return dotId === undefined ? this.requests[n - 1] : this.requestsOf(dotId)[n - 1];
  }

  private wakeWaiters(): void {
    for (const w of this.waiters.splice(0)) {
      const ctx = this.nth(w.dotId, w.n);
      if (ctx) w.resolve(ctx);
      else this.waiters.push(w);
    }
  }
}

async function runStep(step: DotStep | undefined, ctx: TranscriptContext): Promise<AssistantMessage> {
  if (step === undefined) throw new Error("FauxDotModel：这次请求没有带上脚本步骤");
  return typeof step === "function" ? step(ctx) : step;
}

function lastMessageText(ctx: TranscriptContext | undefined): string {
  if (!ctx) return "";
  return textOf(ctx.messages.at(-1));
}

export function textOf(m: unknown): string {
  const c = (m as { content?: unknown } | undefined)?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: { text?: string }) => b.text ?? "").join("");
  return "";
}

/** 所有请求里出现过的文字（调试和断言用）。 */
export function allText(ctx: TranscriptContext): string {
  return ctx.messages.map(textOf).join("\n");
}

/** 上下文里最近一条工具结果（JSON 的解析成对象）。 */
export function lastToolResult<T = Record<string, unknown>>(ctx: TranscriptContext, toolName?: string): T {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i] as { role?: string; toolName?: string };
    if (m.role !== "toolResult" || (toolName && m.toolName !== toolName)) continue;
    const text = textOf(m);
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as T;
    }
  }
  throw new Error(`上下文里没有${toolName ? ` ${toolName} 的` : ""}工具结果`);
}
