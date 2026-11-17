// SPDX-License-Identifier: GPL-3.0-or-later AND MIT
// 改编自 pi-coding-agent 1.5.2（Copyright (c) 2025 Mario Zechner，MIT），dist/core/compaction/compaction.js
// （generateSummaryWithUsage、completeSummarization、buildSummarizationContext、getSummarizationFailure）。
// 照 pi 的部分：请求的拼法（系统提示词 SUMMARIZATION_SYSTEM_PROMPT，一条用户消息 `<conversation>…</conversation>` +
// 有上一份摘要时 `<previous-summary>…</previous-summary>` + 摘要提示词，不带工具，cacheRetention "none"），
// 回复的检查（停止原因 error、length 算失败；调用了工具算失败）。
// OpenDots 的改动（m3-spec 7.5、7.9、7.14，GPL-3.0-or-later）：
// 1. 失败不抛错，返回 `{ ok: false, error }`，带上花费（失败的请求钱也花了，7.11）；原因写中文，进 compaction_failed 通知。
// 2. 回复检查另加：停止原因 aborted、文字为空、超过 summaryMaxChars 都算失败（getSummarizationFailure 给 in_prefix 共用）。
// 3. 对话放不下时从新往旧整条整条地取到预算为止（工具调用和它的结果一起取或一起不取，单条批次消息超过剩下的预算时截到预算、
//    末尾注明"…（后面省略）"）；预算 = 窗口（0 时按 128k）− reserveTokens − 系统提示词、摘要提示词和上一份摘要的估算 − 2000，
//    都用 OpenDots 的 estimateTextTokens；预算 ≤ 0 直接失败。从一轮中间开始时序列化的文字开头加一行（serialize.ts 的 MID_TURN_NOTE）。
// 4. 请求前问一次 7.14 的压缩请求检查（checkRequest）；用调用方给的 StreamFn（测试里是假模型），不走 pi 的 completeSimple 和重试。
// 5. 照 pi 1.5.2 不设 maxTokens（pi 的 #9512：设成 reserveTokens 时思考会吃掉输出上限、摘要以 length 结束而失败），
//    由 pi-ai 用模型的输出上限并按窗口收紧；reserveTokens 只用来算输入的预算。
// 6. 不追加 pi 的读写文件清单（pi-prompts.ts），提示词末尾加 OpenDots 的 Additional focus。
// 7. 系统提示词在 pi 的原文后面加来源说明（pi-prompts.ts 的 serializedSystemPrompt，带旧会话的信封标记）；对话正文和上一份摘要
//    都过 serialize.ts 的 neutralizeForSummary，不能关掉 `<conversation>`、冒充 `<previous-summary>` 或另起一段
//    （审查 inject-serialized-summary-breakout）。
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { contentText, normalizeContext, type Api, type AssistantMessage, type Message, type Model, type SimpleStreamOptions, type Usage } from "@earendil-works/pi-ai";
import { localTimeWithOffset } from "../batch.ts";
import { costOf, estimateTextTokens } from "../stream.ts";
import { buildSummaryPrompt, serializedSystemPrompt } from "./pi-prompts.ts";
import { MID_TURN_NOTE, neutralizeForSummary, serializeConversation, sliceHead } from "./serialize.ts";

/** 窗口为 0（模型没报窗口）时按这个算预算（m3-spec 7.1、7.9）。 */
export const UNKNOWN_CONTEXT_WINDOW = 128_000;
/** 预算里另外留的余量（m3-spec 7.9）。 */
export const SERIALIZED_BUDGET_MARGIN = 2000;
/** 批次消息截到预算时末尾的说明（m3-spec 7.9）。 */
export const BATCH_TRUNCATED_SUFFIX = "…（后面省略）";

/**
 * 回复的检查（m3-spec 7.5 第 3 步，照 pi 的 getSummarizationFailure 再加几条）：返回失败的原因，没问题返回 null。
 * 停止原因 error / aborted / length、有工具调用、文字为空、超过 summaryMaxChars 都算失败。in_prefix 的影子请求也用它。
 */
export function getSummarizationFailure(response: AssistantMessage, opts: { summaryMaxChars: number }): string | null {
  if (response.stopReason === "error") {
    return `摘要请求失败：${sliceHead(response.errorMessage || "未知错误", 500)}`;
  }
  if (response.stopReason === "aborted") {
    return `摘要请求被中止${response.errorMessage ? `：${sliceHead(response.errorMessage, 500)}` : ""}`;
  }
  if (response.stopReason === "length") {
    return "摘要请求到了输出 token 上限，摘要不完整";
  }
  if (response.content.some((block) => block.type === "toolCall")) {
    return "摘要请求调用了工具";
  }
  const text = contentText(response.content).trim();
  if (!text) return "摘要是空的";
  if (text.length > opts.summaryMaxChars) return `摘要有 ${text.length} 字，超过上限 ${opts.summaryMaxChars} 字`;
  return null;
}

/** 回复里的摘要正文（文字段落，去掉首尾空白）。先用 getSummarizationFailure 检查过。 */
export function summaryText(response: AssistantMessage): string {
  return contentText(response.content).trim();
}

/**
 * 序列化办法的用户消息正文（照 pi）：`<conversation>`、有上一份摘要时 `<previous-summary>`，再接摘要提示词。
 * conversationText 是 serializeConversation 的结果（正文已经转义过）；上一份摘要在这里转义（neutralizeForSummary）。
 */
export function buildSerializedPromptText(conversationText: string, previousSummary: string | null, retry = false): string {
  let text = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousSummary !== null) text += `<previous-summary>\n${neutralizeForSummary(previousSummary)}\n</previous-summary>\n\n`;
  text += buildSummaryPrompt({ method: "serialized", update: previousSummary !== null, retry });
  return text;
}

export interface SerializedSummaryInput {
  /**
   * 旧会话里要摘要的消息，按时间从旧到新（已经去掉 excluded 的、紧急压缩时触发它的那段输入，种子里平台写的几项；
   * prepare.ts 的 messagesForSummary 拼好）。按预算从新往旧取由这里做（7.9）。
   */
  messages: readonly Message[];
  /** 旧会话的信封标记：写进系统提示词的来源说明（只有带它的 source=user 条目是用户说的）。 */
  nonce: string;
  /** 旧会话种子里的上一份摘要（prepare.ts 的 previousSummaryOf），没有为 null；有就一定带上，作为 `<previous-summary>`。 */
  previousSummary: string | null;
  /** 发请求用的模型和密钥（DotRuntimeDeps.resolveModel 的结果）。 */
  model: Model<Api>;
  apiKey?: string;
  /** 发请求的函数（DotRuntimeDeps.streamSimple，测试里传假模型的）。 */
  streamSimple: StreamFn;
  /** 模型的上下文窗口；0 表示不知道，按 128k 算（7.9）。 */
  contextWindow: number;
  /** settings.compaction.reserveTokens：算输入预算时给摘要留的输出空间。不当请求的 maxTokens（照 pi，见文件头第 5 条）。 */
  reserveTokens: number;
  /** settings.compaction.summaryMaxChars：回复超过它算失败（7.5 第 3 步）。 */
  summaryMaxChars: number;
  /**
   * 7.14 的压缩请求检查：发请求前用估算的输入 token 数问一次，返回拒绝的原因（不发请求、算失败），放行返回 null。
   * 不查失控保护和日花费。
   */
  checkRequest: (estimatedInputTokens: number) => string | null;
  signal: AbortSignal;
  /** 现在（毫秒）：请求里那条用户消息的 timestamp。 */
  now: number;
  /** 模型支持思考时的思考级别（照 pi，和 Dot 平常一样）；不给就不设。 */
  reasoning?: SimpleStreamOptions["reasoning"];
  /** 照 pi 传给供应商的路由用会话编号；不给就不设。 */
  sessionId?: string;
  /** in_prefix 失败后改用 serialized 不算重试；序列化办法自己重试时为 true，末尾加 NO_TOOLS_REMINDER。默认 false。 */
  retry?: boolean;
}

/** 一次摘要请求的结果。花费、读数和回复不论成败都带上（发了请求就有花费，7.11）；没发请求时为 0 和 null。 */
export interface SerializedSummaryCommon {
  costUsd: number;
  usage: Usage | null;
  /** 供应商的回复（原样），压缩代码要记成 DotMessage 时用；没发请求为 null。 */
  response: AssistantMessage | null;
  /** 请求里那条用户消息的正文；没拼出请求（预算 ≤ 0）为 null。 */
  promptText: string | null;
  /** 估算的输入 token 数（系统提示词 + 那条用户消息）。 */
  estimatedInputTokens: number;
  /** 从新往旧取到了几条消息（截过的那条也算）。 */
  messagesCovered: number;
  /** 有没有因为预算丢掉更早的消息或截短一条批次消息。 */
  truncated: boolean;
}

export type SerializedSummaryResult =
  | ({
      ok: true;
      summary: string;
      /** 摘要实际覆盖的最早一条消息的时间（localTimeWithOffset，紧急压缩时写进种子，7.6）；一条都没取到为 null。 */
      coveredFrom: string | null;
    } & SerializedSummaryCommon)
  | ({ ok: false; error: string } & SerializedSummaryCommon);

/** 一个取舍单位：一批（user / system）、一条助手消息连同紧跟着的工具结果，或者前面没有调用的工具结果。 */
interface Unit {
  messages: Message[];
}

function unitsNewestFirst(messages: readonly Message[]): Unit[] {
  const units: Unit[] = [];
  let pendingResults: Message[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "toolResult") {
      pendingResults.unshift(m);
      continue;
    }
    if (m.role === "assistant") {
      units.push({ messages: [m, ...pendingResults] });
      pendingResults = [];
      continue;
    }
    if (pendingResults.length > 0) {
      units.push({ messages: pendingResults });
      pendingResults = [];
    }
    units.push({ messages: [m] });
  }
  if (pendingResults.length > 0) units.push({ messages: pendingResults });
  return units;
}

function isBatch(m: Message): boolean {
  return m.role === "user" || m.role === "system";
}

/** 最长的前缀，使它的 estimateTextTokens 不超过 maxTokens（ASCII 三个字符一个 token，其他一个字符一个）。 */
function prefixWithinTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  let ascii = 0;
  let other = 0;
  let end = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
    if (Math.ceil(ascii / 3) + other > maxTokens) break;
    end = i + 1;
  }
  return sliceHead(text, end);
}

/** 一条批次消息截到 maxTokens 以内（序列化后的估算），末尾注明"…（后面省略）"；一个字都放不下返回 null。 */
function truncateBatch(m: Message, maxTokens: number): Message | null {
  const full = m.role === "system" ? (typeof m.content === "string" ? m.content : contentText(m.content)) : m.role === "user" ? contentText(m.content, "") : "";
  const overhead = estimateTextTokens(serializeConversation([withText(m, BATCH_TRUNCATED_SUFFIX)]));
  const head = prefixWithinTokens(full, maxTokens - overhead);
  if (!head) return null;
  return withText(m, `${head}${BATCH_TRUNCATED_SUFFIX}`);
}

function withText(m: Message, text: string): Message {
  if (m.role === "system") return { ...m, content: text, sections: undefined };
  return { ...(m as Message & { role: "user" }), content: [{ type: "text", text }] };
}

function timestampOf(m: Message): number | null {
  const t = (m as { timestamp?: unknown }).timestamp;
  return typeof t === "number" && t > 0 ? t : null;
}

/**
 * 序列化办法的摘要请求（m3-spec 7.5、7.9）：按预算从新往旧取消息，拼请求，发一次，检查回复。
 * 预算 ≤ 0（窗口放不下摘要请求）时不发请求，返回失败"窗口 M token，放不下摘要请求"。不抛错（StreamFn 抛的也接住）。
 */
export async function generateSerializedSummary(input: SerializedSummaryInput): Promise<SerializedSummaryResult> {
  const window = input.contextWindow > 0 ? input.contextWindow : UNKNOWN_CONTEXT_WINDOW;
  const retry = input.retry === true;
  const systemPrompt = serializedSystemPrompt(input.nonce);
  const empty: SerializedSummaryCommon = {
    costUsd: 0,
    usage: null,
    response: null,
    promptText: null,
    estimatedInputTokens: 0,
    messagesCovered: 0,
    truncated: false,
  };
  // 固定部分：系统提示词、空的 <conversation>、上一份摘要、摘要提示词、可能的"从一轮中间开始"一行。
  const fixed = estimateTextTokens(systemPrompt) + estimateTextTokens(buildSerializedPromptText(MID_TURN_NOTE, input.previousSummary, retry));
  const budget = window - input.reserveTokens - fixed - SERIALIZED_BUDGET_MARGIN;
  if (budget <= 0) return { ok: false, error: `窗口 ${window} token，放不下摘要请求`, ...empty };

  // 从新往旧取（7.9）
  let remaining = budget;
  const taken: Message[][] = [];
  let truncated = false;
  for (const unit of unitsNewestFirst(input.messages)) {
    // 每个单位前后的 "\n\n" 也算上（按 1 个 token）
    const cost = estimateTextTokens(serializeConversation(unit.messages)) + 1;
    if (cost <= remaining) {
      taken.unshift(unit.messages);
      remaining -= cost;
      continue;
    }
    truncated = true;
    const only = unit.messages.length === 1 ? unit.messages[0]! : null;
    if (only && isBatch(only)) {
      const cut = truncateBatch(only, remaining - 1);
      if (cut) taken.unshift([cut]);
    }
    break;
  }
  const selected = taken.flat();
  if (selected.length < input.messages.length) truncated = true;
  if (selected.length === 0 && input.previousSummary === null) {
    return { ok: false, error: input.messages.length === 0 ? "没有可以摘要的内容" : "最近的一条消息就放不下摘要请求", ...empty, truncated };
  }
  const startsMidTurn = selected.length > 0 && !isBatch(selected[0]!);
  const conversationText = serializeConversation(selected, { startsMidTurn });
  const promptText = buildSerializedPromptText(conversationText, input.previousSummary, retry);
  const estimatedInputTokens = estimateTextTokens(systemPrompt) + estimateTextTokens(promptText);
  const firstTs = selected.length > 0 ? timestampOf(selected[0]!) : null;
  const coveredFrom = firstTs === null ? null : localTimeWithOffset(firstTs);
  const base: SerializedSummaryCommon = { ...empty, promptText, estimatedInputTokens, messagesCovered: selected.length, truncated };

  const refusal = input.checkRequest(estimatedInputTokens);
  if (refusal) return { ok: false, error: refusal, ...base };

  const context = normalizeContext({
    systemPrompt,
    messages: [{ role: "user", content: [{ type: "text", text: promptText }], timestamp: input.now }],
  });
  const options: SimpleStreamOptions = {
    signal: input.signal,
    // 一次性的大输入，写缓存只多花钱（照 pi，m3-spec 6.5 第 4 条）
    cacheRetention: "none",
    // 不设 maxTokens（照 pi 1.5.2，文件头第 5 条）：pi-ai 用模型的输出上限、按窗口收紧，思考不会把摘要挤到 length
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.model.reasoning && input.reasoning ? { reasoning: input.reasoning } : {}),
  };
  let response: AssistantMessage;
  try {
    const stream = await input.streamSimple(input.model, context, options);
    response = await stream.result();
  } catch (e) {
    return { ok: false, error: `摘要请求失败：${sliceHead(e instanceof Error ? e.message : String(e), 500)}`, ...base };
  }
  const done: SerializedSummaryCommon = { ...base, response, usage: response.usage, costUsd: costOf(input.model, response.usage) };
  const failure = getSummarizationFailure(response, { summaryMaxChars: input.summaryMaxChars });
  if (failure) return { ok: false, error: failure, ...done };
  return { ok: true, summary: summaryText(response), coveredFrom, ...done };
}
