// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 验收（m3-spec 12.1）的纯函数：token 估算（照平台的算法）、触发点和小窗口怎么选、紧急压缩那条大消息要多大、
// 摘要的六节、存记忆那一轮调了哪些工具、新会话的种子和记忆索引、每一步的用量和花费、找某条消息的回复。
// 都不读文件、不联网，单元测试（test/e2e-m3-acceptance-dry.test.ts）直接测它们。
import type { DotCompaction, DotMessage, DotSession, DotTurn } from "@opendots/contracts";
import { envelopeItems, type EnvelopeItem } from "../../src/envelope.ts";
import { hitRate, messageText, round6 } from "../m2-acceptance/analyze.ts";

// ---------------- 平台的 token 估算（照抄 server/src/dot/stream.ts，那里没有导出） ----------------

/** 平台估算 token 的办法（estimateTextTokens）：ASCII 三个字符一个，其他字符一个一个。中文按它估会比供应商的读数多。 */
export function estimateTextTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 3) + other;
}

/** 整段消息的估算（每条 JSON.stringify 后估）：干跑的假模型拿它当读数，触发点、切点和平台用的是同一套数。 */
export function estimateMessages(messages: readonly unknown[]): number {
  let n = 0;
  for (const m of messages) n += estimateTextTokens(JSON.stringify(m));
  return n;
}

/**
 * 会话开头那条系统消息（系统提示词加工具集）的估算：平台把它们放在一条 system 消息里整段估算，
 * 这里按两部分分别估再加一点包装的余量，和平台的数差几十个 token。
 */
export function systemEstimate(s: Pick<DotSession, "systemPrompt" | "tools">): number {
  return estimateTextTokens(s.systemPrompt) + estimateTextTokens(JSON.stringify(s.tools)) + 64;
}

// ---------------- 触发点、小窗口、大消息 ----------------

/** m3-spec 12.1 第 1 步写的触发点（usage.warnAbsoluteTokens）。 */
export const SPEC_TRIGGER_TOKENS = 8000;
/** 自动选触发点时，系统提示词之外留给对话的估算 token 数（摘要、原话、保留的原文都要放得下，见 autoTriggerTokens）。 */
export const TRIGGER_HEADROOM = 10_000;

/**
 * 自动选触发点：m3-spec 写的 8000 比专业 Dot 的系统提示词加工具集的估算（约 1 万）还小，压缩后的新会话一开始就到触发点，
 * 压缩一定失败（"压缩后仍超过触发点"，7.6）。所以取 max(8000, 系统消息的估算 + TRIGGER_HEADROOM)，按千取整。
 */
export function autoTriggerTokens(systemTokens: number): number {
  return Math.max(SPEC_TRIGGER_TOKENS, Math.ceil((systemTokens + TRIGGER_HEADROOM) / 1000) * 1000);
}

/**
 * 第 7 步的小窗口（Dot 的 ModelRef.contextWindow 覆盖值）：要放得下系统提示词、摘要、原话和那条大消息，
 * 序列化的摘要请求的预算（窗口 − reserveTokens − 提示词 − 2000）也要是正数。取 max(60000, 系统消息估算 × 5)，按万取整。
 */
export function autoSmallWindow(systemTokens: number): number {
  return Math.max(60_000, Math.ceil((systemTokens * 5) / 10_000) * 10_000);
}

export interface EmergencyPlan {
  /** 硬上限（窗口 × hardFraction）。 */
  hard: number;
  /** 第 7 步第一条大消息的估算 token 数：加上现在的上下文超过硬上限（触发紧急压缩）。 */
  bigTokens: number;
  /** 紧急压缩后第一次请求的估算上限：系统消息 + 种子 + 保留的原文 + 大消息，要不超过硬上限才能重试成功。 */
  afterBound: number;
  /** 照这个估算，紧急压缩后重试能不能放下（只是估算：摘要多长取决于模型）。 */
  retryFits: boolean;
  /** 比窗口还大的那条消息的估算 token 数。 */
  oversizeTokens: number;
}

/**
 * 第 7 步的大消息多大：现在的上下文 current（读数加估算）+ 大消息 > 硬上限，并且多出窗口的 5% 作余量；
 * seedBound 是压缩后系统消息、种子（摘要、原话）、保留的原文加起来的估算上限。
 */
export function planEmergency(o: { window: number; hardFraction: number; current: number; seedBound: number }): EmergencyPlan {
  const hard = Math.floor(o.window * o.hardFraction);
  const bigTokens = Math.max(1000, Math.ceil(hard - o.current) + Math.ceil(o.window * 0.05));
  const afterBound = o.seedBound + bigTokens;
  return { hard, bigTokens, afterBound, retryFits: afterBound <= hard, oversizeTokens: o.window + 5000 };
}

/** 第 7 步加长上下文时，到这个估算就不再加（窗口的 55%：第 7 步的触发点是窗口的 90%，每次加的不超过窗口的 20%）。 */
export function growTarget(window: number): number {
  return Math.floor(window * 0.55);
}

// ---------------- 文字 ----------------

const FILLER_WORDS = [
  "模块",
  "接口",
  "数据",
  "页面",
  "部署",
  "测试",
  "日志",
  "配置",
  "缓存",
  "权限",
  "报表",
  "导出",
  "登录",
  "分页",
  "通知",
  "队列",
];

/**
 * 正好 n 个非 ASCII 字符的中文文字（平台估算就是 n 个 token）：编号的条目，每条一句话。用来撑大上下文，不含任何 ASCII。
 * seed 让不同的段落不一样（缓存不会因为内容相同而白白命中）。
 */
export function cjkText(n: number, seed = 0): string {
  const digits = "零一二三四五六七八九";
  const num = (k: number) =>
    String(k)
      .split("")
      .map((d) => digits[Number(d)])
      .join("");
  let out = "";
  for (let i = 0; out.length < n; i++) {
    const a = FILLER_WORDS[(i + seed) % FILLER_WORDS.length]!;
    const b = FILLER_WORDS[(i * 7 + seed * 3 + 5) % FILLER_WORDS.length]!;
    out += `第${num(i + 1)}条：${a}和${b}之间的约定照旧，改动前先在评审里说明，改完补上记录。\n`;
  }
  return out.slice(0, n);
}

/** 一份背景资料（第 k 份，约 chars 字）：开头写清楚讲了哪几个模块，后面是条目。 */
export function backgroundDoc(k: number, chars: number): { title: string; description: string; body: string } {
  const mods = [0, 1, 2].map((i) => FILLER_WORDS[(k * 3 + i) % FILLER_WORDS.length]!);
  const head = `# 项目背景资料（第${"一二三四五六七八九十"[k - 1] ?? k}份）\n\n这份资料讲${mods.join("、")}三个模块的约定。\n\n`;
  return {
    title: `项目背景资料 ${k}`,
    description: `${mods.join("、")}三个模块的约定（长文，按需用 memory_view 读）`,
    body: head + cjkText(Math.max(0, chars - head.length), k),
  };
}

// ---------------- 摘要 ----------------

/** 摘要要有的各节（照 pi 的格式，m3-spec 7.5）。 */
export const SUMMARY_HEADINGS = [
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

/** 摘要里有哪几节、缺哪几节（按行开头比，大小写不敏感）。 */
export function summarySections(summary: string | null | undefined): { present: string[]; missing: string[] } {
  const lines = (summary ?? "").split("\n").map((l) => l.trim().toLowerCase());
  const present: string[] = [];
  const missing: string[] = [];
  for (const h of SUMMARY_HEADINGS) (lines.some((l) => l.startsWith(h.toLowerCase())) ? present : missing).push(h);
  return { present, missing };
}

/** 文字里出现了哪些平台编号（wo_、mem_、dot_……），去重。 */
export function platformIds(text: string, prefixes: readonly string[] = ["wo", "mem", "dot", "ag", "inf", "dlv"]): string[] {
  const re = new RegExp(`\\b(?:${prefixes.join("|")})_[0-9a-f-]{8,}`, "g");
  return [...new Set(text.match(re) ?? [])];
}

// ---------------- 会话里的消息 ----------------

interface ToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  arguments?: unknown;
}

/** 一条助手消息里的工具调用。 */
export function toolCallsOf(m: unknown): ToolCallBlock[] {
  const msg = m as { role?: string; content?: unknown } | null;
  if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return [];
  return msg.content.filter((b: { type?: string }) => b?.type === "toolCall") as ToolCallBlock[];
}

/** 助手消息里的文字（不含思考内容和工具调用）。 */
export function assistantText(m: unknown): string {
  const msg = m as { role?: string; content?: unknown } | null;
  if (msg?.role !== "assistant") return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content.map((b: { type?: string; text?: string }) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
}

/** 存记忆那一轮的工具调用（m3-spec 7.4）：调了哪些、记忆工具以外的有没有被挡回去。 */
export interface FlushTurnReport {
  /** 存记忆那条通知的角色（user 或 system，第 12 节第 9 项）。 */
  batchRole: string | null;
  requests: number;
  calls: { name: string; blocked: boolean }[];
  memoryCalls: number;
  otherCalls: number;
  /** 记忆工具以外的调用都被挡回去了（工具结果里有挡回去的说法）。 */
  othersBlocked: boolean;
  /** 最后一条助手消息的文字。 */
  finalText: string;
}

/**
 * 从旧会话的消息里取出存记忆那一轮：从 flushFromOrdinal 那一批之后、到第一条 excluded（影子 Agent 的摘要请求）之前。
 * blockText 是平台挡回去时工具结果里的说法（FLUSH_TOOL_BLOCK_TEXT）。
 */
export function flushTurnReport(oldMessages: readonly DotMessage[], flushFromOrdinal: number | null, blockText: string): FlushTurnReport | null {
  if (flushFromOrdinal === null) return null;
  const sorted = [...oldMessages].sort((a, b) => a.ordinal - b.ordinal);
  const batch = sorted.find((m) => m.ordinal === flushFromOrdinal) ?? null;
  const tail: DotMessage[] = [];
  for (const m of sorted) {
    if (m.ordinal <= flushFromOrdinal) continue;
    if (m.excluded) break;
    tail.push(m);
  }
  const results = new Map<string, string>();
  for (const m of tail) {
    const msg = m.message as { role?: string; toolCallId?: string };
    if (msg.role === "toolResult" && msg.toolCallId) results.set(msg.toolCallId, messageText(msg));
  }
  const calls: { name: string; blocked: boolean }[] = [];
  let requests = 0;
  let finalText = "";
  for (const m of tail) {
    if (m.role !== "assistant") continue;
    requests += 1;
    finalText = assistantText(m.message) || finalText;
    for (const c of toolCallsOf(m.message)) calls.push({ name: c.name, blocked: (results.get(c.id) ?? "").includes(blockText) });
  }
  const others = calls.filter((c) => !c.name.startsWith("memory_"));
  return {
    batchRole: batch?.role ?? null,
    requests,
    calls,
    memoryCalls: calls.length - others.length,
    otherCalls: others.length,
    othersBlocked: others.every((c) => c.blocked),
    finalText,
  };
}

/** 新会话的种子（前 seedCount 条，m3-spec 7.6）里的信封条目。 */
export function seedItems(newMessages: readonly DotMessage[], seedCount: number): EnvelopeItem[] {
  const sorted = [...newMessages].sort((a, b) => a.ordinal - b.ordinal);
  return sorted.slice(0, Math.max(seedCount, 1)).flatMap((m) => envelopeItems(messageText(m.message)));
}

/** 会话里所有消息的信封条目（种子和复制过来的原文都算）。 */
export function sessionItems(messages: readonly DotMessage[]): EnvelopeItem[] {
  return [...messages]
    .filter((m) => !m.excluded && (m.role === "user" || m.role === "system"))
    .sort((a, b) => a.ordinal - b.ordinal)
    .flatMap((m) => envelopeItems(messageText(m.message)));
}

/** 影子 Agent 的摘要请求（旧会话末尾 excluded 的 user 消息，kind=compaction_request）的正文；序列化办法的没有（只留了占位）。 */
export function summaryRequestText(oldMessages: readonly DotMessage[]): string | null {
  const req = [...oldMessages]
    .sort((a, b) => b.ordinal - a.ordinal)
    .find((m) => m.excluded && m.role === "user" && messageText(m.message).includes("kind=compaction_request"));
  if (!req) return null;
  return envelopeItems(messageText(req.message)).find((i) => i.kind === "compaction_request")?.text ?? messageText(req.message);
}

/**
 * 找一条消息（带唯一记号 marker 的那一批）之后 Dot 的回复：在这个 Dot 的各个会话里找最早一条带记号、后面有助手文字的批次，
 * 取它到下一批之前所有助手消息的文字。压缩时这批会被复制进新会话（同样的文字），取最早有回复的那一处。
 */
export function replyTo(sessions: readonly Pick<DotSession, "id" | "startedAt">[], messages: readonly DotMessage[], marker: string): { sessionId: string; text: string; toolCalls: string[] } | null {
  const ordered = [...sessions].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  for (const s of ordered) {
    const list = messages.filter((m) => m.sessionId === s.id && !m.excluded).sort((a, b) => a.ordinal - b.ordinal);
    for (let i = 0; i < list.length; i++) {
      const m = list[i]!;
      if ((m.role !== "user" && m.role !== "system") || !messageText(m.message).includes(marker)) continue;
      let text = "";
      const toolCalls: string[] = [];
      for (let j = i + 1; j < list.length; j++) {
        const n = list[j]!;
        if (n.role === "user" || n.role === "system") break;
        if (n.role !== "assistant") continue;
        const t = assistantText(n.message);
        if (t) text += (text ? "\n" : "") + t;
        toolCalls.push(...toolCallsOf(n.message).map((c) => c.name));
      }
      if (text) return { sessionId: s.id, text, toolCalls };
    }
  }
  return null;
}

/** 会话里最后一批（user 或 system 的批次消息）。 */
export function lastBatch(messages: readonly DotMessage[]): DotMessage | null {
  return (
    [...messages]
      .filter((m) => !m.excluded && (m.role === "user" || m.role === "system"))
      .sort((a, b) => b.ordinal - a.ordinal)[0] ?? null
  );
}

// ---------------- 用量和花费 ----------------

export interface TurnUsage {
  turns: number;
  modelRequests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd: number;
  /** cacheRead / (input + cacheRead + cacheWrite)。 */
  hitRate: number | null;
  byPurpose: Record<string, number>;
}

/** 一组 Dot 轮次的用量合计（DotTurn 的 inputTokens 是没命中缓存的输入，和 pi-ai 的 usage.input 一样）。 */
export function turnUsage(turns: readonly Pick<DotTurn, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd" | "modelRequests" | "purpose">[]): TurnUsage {
  const n = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const u = { turns: turns.length, modelRequests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 };
  const byPurpose: Record<string, number> = {};
  for (const t of turns) {
    u.modelRequests += n(t.modelRequests);
    u.input += n(t.inputTokens);
    u.cacheRead += n(t.cacheReadTokens);
    u.cacheWrite += n(t.cacheWriteTokens);
    u.output += n(t.outputTokens);
    u.costUsd += n(t.costUsd);
    byPurpose[t.purpose] = (byPurpose[t.purpose] ?? 0) + 1;
  }
  return { ...u, costUsd: round6(u.costUsd), hitRate: hitRate(u.input, u.cacheRead, u.cacheWrite), byPurpose };
}

/** 在 [from, to) 里开始的轮次。 */
export function turnsBetween<T extends Pick<DotTurn, "startedAt">>(turns: readonly T[], from: string, to: string | null): T[] {
  return turns.filter((t) => t.startedAt >= from && (to === null || t.startedAt < to));
}

/** 一次压缩的摘要请求的用量（purpose=compaction_summary 的轮次）。 */
export function summaryTurnUsage(c: Pick<DotCompaction, "turnIds">, turns: readonly DotTurn[]): TurnUsage {
  const mine = turns.filter((t) => c.turnIds.includes(t.id) && t.purpose === "compaction_summary");
  return turnUsage(mine);
}

// ---------------- 带过去的原话（m3-spec 7.6，照抄 server/src/dot/compaction/prepare.ts 的规则，那里没有从 @opendots/server 导出） ----------------

/** 单条原话最多带多少字（USER_MESSAGE_ITEM_MAX_CHARS）。 */
export const USER_MESSAGE_ITEM_MAX_CHARS = 2000;
/** 截过的原话末尾的说明（USER_MESSAGE_TRUNCATED_SUFFIX）。 */
export const USER_MESSAGE_TRUNCATED_SUFFIX = "…（后面省略，原文在网页的对话记录里）";

/** 平台截原话的长度（clipUserMessage：超过 2000 字截到 2000 字再加说明；按 UTF-16 长度算，这里的文字没有代理对）。 */
export function clippedUserMessageLength(text: string): number {
  return text.length > USER_MESSAGE_ITEM_MAX_CHARS ? USER_MESSAGE_ITEM_MAX_CHARS + USER_MESSAGE_TRUNCATED_SUFFIX.length : text.length;
}

/**
 * 某条原话没带进新会话，按平台的规则（从新往旧取，单条截到 2000 字，总长不超过 maxChars，取不下就停）说得通吗：
 * 已经带过去的那些（都比它新）加上它截过的长度超过 maxChars，就是正常地放不下了。carried 是新会话种子里
 * source=user kind=earlier_user_message 的条目的文字（已经是截过的）。
 */
export function userQuoteDropExplained(carried: readonly string[], dropped: string, maxChars: number): { explained: boolean; carriedChars: number; droppedChars: number; maxChars: number } {
  const carriedChars = carried.reduce((s, t) => s + t.length, 0);
  const droppedChars = clippedUserMessageLength(dropped);
  return { explained: carriedChars + droppedChars > maxChars, carriedChars, droppedChars, maxChars };
}

// ---------------- 思考内容（m3-spec 第 12 节第 8 项） ----------------

/** 一条助手消息里非空的思考块有几个（pi-ai 的 type=thinking，DeepSeek 的 reasoning_content 也存成这个）。 */
export function thinkingBlocks(m: unknown): number {
  const msg = m as { role?: string; content?: unknown } | null;
  if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return 0;
  return msg.content.filter((b: { type?: string; thinking?: unknown }) => b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim() !== "").length;
}

// ---------------- 读数（m3-spec 第 12 节第 5～7 项） ----------------

type UsageLike = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };

/** 一条助手消息的输入侧读数（输入 + 缓存读 + 缓存写，不含输出）；没有读数（复制进新会话的那些读数清零了）返回 null。 */
export function inputReadingOf(m: unknown): { input: number; cacheRead: number; cacheWrite: number; total: number } | null {
  const u = (m as { usage?: UsageLike } | null)?.usage;
  if (!u) return null;
  const input = u.input ?? 0;
  const cacheRead = u.cacheRead ?? 0;
  const cacheWrite = u.cacheWrite ?? 0;
  const total = input + cacheRead + cacheWrite;
  return total > 0 ? { input, cacheRead, cacheWrite, total } : null;
}

export interface CacheCoverage {
  /** 摘要请求之前最后一次正式请求（存记忆那一轮的最后一次）的输入侧读数。 */
  previousTotal: number | null;
  previousCacheRead: number | null;
  /** 摘要请求的缓存读取。 */
  summaryCacheRead: number | null;
  summaryTotal: number | null;
  /** summaryCacheRead / previousTotal：摘要请求的前缀和上一次正式请求逐字节一样时接近 1（缓存按块算，会差一点）。 */
  coverage: number | null;
}

/**
 * 沿用前缀的摘要请求覆盖了多少上一次正式请求（m3-spec 第 12 节第 5、6 项）：上一次正式请求是旧会话里最后一条摘要请求
 * （excluded、kind=compaction_request）之前最后一条有读数的助手消息；摘要请求的读数是那条请求后面 excluded 的助手消息。
 */
export function summaryCacheCoverage(oldMessages: readonly DotMessage[]): CacheCoverage {
  const sorted = [...oldMessages].sort((a, b) => a.ordinal - b.ordinal);
  let reqAt = -1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const m = sorted[i]!;
    if (m.excluded && m.role === "user" && messageText(m.message).includes("kind=compaction_request")) {
      reqAt = i;
      break;
    }
  }
  const none: CacheCoverage = { previousTotal: null, previousCacheRead: null, summaryCacheRead: null, summaryTotal: null, coverage: null };
  if (reqAt < 0) return none;
  const prev = sorted
    .slice(0, reqAt)
    .reverse()
    .find((m) => !m.excluded && m.role === "assistant" && inputReadingOf(m.message) !== null);
  const sum = sorted.slice(reqAt + 1).find((m) => m.excluded && m.role === "assistant" && inputReadingOf(m.message) !== null);
  const p = prev ? inputReadingOf(prev.message) : null;
  const s = sum ? inputReadingOf(sum.message) : null;
  return {
    previousTotal: p?.total ?? null,
    previousCacheRead: p?.cacheRead ?? null,
    summaryCacheRead: s?.cacheRead ?? null,
    summaryTotal: s?.total ?? null,
    coverage: p && s ? round6(s.cacheRead / p.total) : null,
  };
}

export interface EstimateSample {
  sessionId: string;
  ordinal: number;
  /** 平台的估算：系统消息 + 这条回复之前的消息。 */
  estimate: number;
  /** 供应商的读数（输入 + 缓存读 + 缓存写）。 */
  reading: number;
  ratio: number;
}

export interface EstimateDelta {
  sessionId: string;
  fromOrdinal: number;
  toOrdinal: number;
  /** 两次请求之间新加的消息的估算（都是大段中文：读背景资料的结果、长文字）。 */
  estimate: number;
  reading: number;
  ratio: number;
}

const stats = (xs: readonly number[]): { n: number; median: number | null; min: number | null; max: number | null } => {
  if (xs.length === 0) return { n: 0, median: null, min: null, max: null };
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return { n: s.length, median: round6(median), min: round6(s[0]!), max: round6(s.at(-1)!) };
};

/**
 * 中文的 token 估算对不对（m3-spec 第 12 节第 7 项）：每次正式请求（会话里没 excluded、有读数的助手消息）拿平台的估算
 * （systemEstimate + 之前的消息逐条 JSON 估算）和读数（输入侧，不含输出）比；再看相邻两次请求之间新加了一大段
 * （估算 ≥ minDelta，基本是读背景资料的结果和长文字，都是中文）时，读数涨了多少。ratio = 读数 / 估算，小于 1 说明估算偏多。
 */
export function estimateVsReadings(
  sessions: readonly { id: string; systemEstimate: number }[],
  messages: readonly DotMessage[],
  minDelta = 1500,
): {
  samples: EstimateSample[];
  deltas: EstimateDelta[];
  overall: ReturnType<typeof stats>;
  cjkDeltas: ReturnType<typeof stats>;
} {
  const samples: EstimateSample[] = [];
  const deltas: EstimateDelta[] = [];
  for (const s of sessions) {
    const list = messages.filter((m) => m.sessionId === s.id && !m.excluded).sort((a, b) => a.ordinal - b.ordinal);
    let est = s.systemEstimate;
    let prev: EstimateSample | null = null;
    for (const m of list) {
      const r = m.role === "assistant" ? inputReadingOf(m.message) : null;
      if (r) {
        const cur: EstimateSample = { sessionId: s.id, ordinal: m.ordinal, estimate: est, reading: r.total, ratio: round6(r.total / Math.max(1, est)) };
        samples.push(cur);
        if (prev && cur.estimate - prev.estimate >= minDelta && cur.reading > prev.reading) {
          const e = cur.estimate - prev.estimate;
          deltas.push({ sessionId: s.id, fromOrdinal: prev.ordinal, toOrdinal: cur.ordinal, estimate: e, reading: cur.reading - prev.reading, ratio: round6((cur.reading - prev.reading) / e) });
        }
        prev = cur;
      }
      est += estimateTextTokens(JSON.stringify(m.message));
    }
  }
  return { samples, deltas, overall: stats(samples.map((x) => x.ratio)), cjkDeltas: stats(deltas.map((x) => x.ratio)) };
}
