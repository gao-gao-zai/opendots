// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩出来的新会话（m3-spec 7.6）：选切点、复制和处理原文、收集原话、拼种子、估算。OpenDots 自己的代码，归 C 块（m3-spec 第 11 节）。
// 都是纯函数：读模型、投递、系统提示词由调用方（D 块的 dot.compact 动作）读好传进来，这里只算。
import type { CompactionTrigger, Delivery, DotMessage, DotMessageInput } from "@opendots/contracts";
import { renderItem } from "@opendots/core";
import type { Message } from "@earendil-works/pi-ai";
import { localTimeWithOffset } from "../batch.ts";
import { estimateTextTokens } from "../stream.ts";
import { cutCandidates, estimateMessageTokens, findCutPoint } from "./cut-point.ts";
import { messageText, parseEnvelope } from "./envelope-items.ts";
import { sliceHead } from "./serialize.ts";

/**
 * dot.session.compacted 负载的上限（m3-spec 7.6）：按负载 JSON 的 UTF-8 字节数核对，
 * 超了先不保留原文（紧急压缩时那段输入照样带上），还超就这次压缩失败。不做成设置项。
 */
export const MAX_SWAP_PAYLOAD_BYTES = 2 * 1024 * 1024;

/** 种子以外负载部分（newSession 的系统提示词、工具集、状态板……）的字节数没给时，在系统提示词和工具集之外再留的余量。 */
export const DEFAULT_PAYLOAD_MARGIN_BYTES = 64 * 1024;

/** 带过去的用户原话：单条上限和截断时的说明（m3-spec 7.6"用户原话"）。 */
export const USER_MESSAGE_ITEM_MAX_CHARS = 2000;
export const USER_MESSAGE_TRUNCATED_SUFFIX = "…（后面省略，原文在网页的对话记录里）";

/** 算作"用户原话"的投递种类（m3-spec 7.6，和 triggerOf 认的三种一样）。 */
export const USER_MESSAGE_KINDS: readonly string[] = ["user_message", "user_reply", "user_agent_action"];

/** 读的是平台里随时能重读的东西的工具：复制原文时结果换成一行占位（m3-spec 7.6，D-26）。 */
export const READ_TOOL_NAMES: readonly string[] = ["agent_read", "work_order_read", "info_read", "workspace_read", "memory_view", "dot_memory_index"];

/** 种子里平台的第一句话（m3-spec 7.6）。 */
export const SEED_INTRO =
  "这是压缩后的新会话。下面依次是：你压缩前写的摘要、用户之前说过的原话、压缩前最近的一段原文。用户档案、记忆索引、状态板已经按现在的情况更新在系统提示词里。";

/** 读工具结果的占位（m3-spec 7.6）。 */
export function readToolPlaceholder(toolName: string): string {
  return `[压缩时省略：${toolName} 的结果。需要时重新调用。]`;
}

/**
 * 紧急压缩时种子末尾平台的话（m3-spec 7.6）。`summaryFrom` 是序列化的摘要覆盖的最早一条消息的时间；
 * 一条原文都没取到（只有上一份摘要）时为 null，改说"没有覆盖新的原文"。
 */
export function emergencyNote(summaryFrom: string | null): string {
  const covered = summaryFrom === null ? "摘要没有覆盖新的原文（只沿用了上一份摘要）" : `摘要只覆盖了从 ${summaryFrom} 起的内容`;
  return `这次是紧急压缩，没有先存记忆，${covered}。有需要记下的，现在用记忆工具补上。`;
}

/**
 * 一条要带进新会话的用户原话（m3-spec 7.6"用户原话"）。用 collectUserMessages 从旧会话收集；调用方也可以自己拼。
 * 来源两处：旧会话里 source=user 的条目（kind 是 user_message、user_reply、user_agent_action），
 * 和旧会话种子里的 earlier_user_message（压缩链上更早的原话）。
 */
export interface UserMessageSource {
  /** 原来的投递编号（dlv_…），写进 `delivery=` 属性；找不到对应的投递时为 null（不写这个属性）。 */
  deliveryId: string | null;
  /** 原来的时间，写进 `at=` 属性（格式和批次消息里的时间一样，localTimeWithOffset），也用来排先后。 */
  at: string;
  /** 原文，不转义（source=user 的规矩）。单条超过 2000 字由 prepareNewSession 截。 */
  text: string;
  /**
   * 旧会话里带进它的那条消息的序号，用来去掉已经在保留原文里的；
   * 来自旧种子的 earlier_user_message 为 null（种子从不复制）。
   */
  ordinal: number | null;
}

/** 紧急压缩的额外信息（m3-spec 7.6"紧急压缩例外"、7.9）。 */
export interface EmergencyInput {
  /**
   * 触发紧急压缩的那段输入从旧会话第几条开始（到最后一条为止）：
   * 最后一条成功的助手回复之后的消息。它们一定原样复制进新会话，不受"不保留原文"管，也不参加"到触发点就失败"的判断。
   * 这里是工具结果（一轮中途超长、静默超长带工具调用）时，prepareNewSession 把发出这些调用的助手消息一起带上
   * （见 emergencyStartOrdinal）。
   */
  fromOrdinal: number;
  /** 序列化的摘要覆盖的最早时间（generateSerializedSummary 的 coveredFrom），写进种子里那句话；null 见 emergencyNote。 */
  summaryFrom: string | null;
}

export interface PrepareNewSessionInput {
  /** 这个 Dot 自己的编号：摘要条目的 `from_dot=`。 */
  dotId: string;
  /** 这次压缩的编号（dcp_…）：摘要条目的 `compaction=`。 */
  compactionId: string;
  trigger: CompactionTrigger;
  /** 旧会话的信封标记，新会话沿用（7.2）：种子里的各项用它拼 `<<od:<nonce>:item …>>`。 */
  nonce: string;
  /** 旧会话的全部消息（顺序不限，按序号处理）。 */
  messages: readonly DotMessage[];
  /** 旧会话开头有几条种子消息。 */
  seedCount: number;
  /** 摘要正文（已经过 cleanText 和密钥脱敏，7.5 第 5 步）。条目里照 source=dot 的规矩转义。 */
  summary: string;
  /** 存记忆那一批从第几条开始；没有存记忆为 null。保留的原文停在它之前。 */
  flushFromOrdinal: number | null;
  /** 要带进新会话的用户原话的来源，顺序不限（prepareNewSession 按时间排、从新往旧取）。 */
  userMessages: readonly UserMessageSource[];
  /**
   * trigger 是 emergency 时必填。其他压缩打断了一段没有回复的输入时（整体审查 races-1），runtime 也用它把那段输入原样带上
   * （这里照样不受"不保留原文"管、不参加"到触发点"的判断；带上以后到不到触发点由 runtime 看 tokensAfter 再定）；
   * 那时不写紧急压缩的那句话，summaryFrom 不用。其余为 null。
   */
  emergency: EmergencyInput | null;
  /** 新会话的系统提示词和工具集（估算用）。 */
  systemPrompt: string;
  tools: readonly { name: string; description: string; parameters: unknown }[];
  /** settings.compaction 里用到的几项。 */
  keepRecentTokens: number;
  userMessagesMaxChars: number;
  /** 触发点（token 数）：新上下文的估算不能到它。 */
  triggerTokens: number;
  /** 现在（毫秒）：单独一条种子消息的批头时间和 timestamp。 */
  now: number;
  /**
   * dot.session.compacted 负载里 messages 以外部分（newSession：系统提示词、工具集、状态板快照……）的 UTF-8 字节数，
   * 用来核对 MAX_SWAP_PAYLOAD_BYTES。没给时按系统提示词和工具集的 JSON 加 DEFAULT_PAYLOAD_MARGIN_BYTES 算。
   */
  otherPayloadBytes?: number;
}

export interface PreparedNewSession {
  /** 新会话的消息：前 seedCount 条是种子，其余是复制的原文。 */
  messages: DotMessageInput[];
  /** 现在固定是 1（种子和第一条原文合成一条时，合成的那条也算种子，m3-spec 2.2）。 */
  seedCount: number;
  /**
   * 复制的原文从旧会话第几条开始；一条原文都不复制时为 null。
   * 紧急压缩时普通的原文全部不保留、只带触发它的那段输入的，是那段输入的第一条
   * （那段输入以工具结果开头时是发出这些调用的助手消息，emergencyStartOrdinal）。
   */
  cutOrdinal: number | null;
  /** 新上下文的估算（系统提示词 + 工具 + 种子 + 原文，estimateTextTokens），写 lastContextTokens 和 DotCompaction.tokensAfter。 */
  tokensAfter: number;
  /** 负载的估算字节数（messages 的 JSON 加 otherPayloadBytes）。 */
  payloadBytes: number;
  /** 种子里带了几条用户原话。 */
  userMessageCount: number;
}

export type PrepareNewSessionResult = ({ ok: true } & PreparedNewSession) | { ok: false; error: string };

// ================= 收集：用户原话、上一份摘要、给序列化办法的消息 =================

function parseTime(at: string): number {
  const t = Date.parse(at);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * 从旧会话收集用户原话（m3-spec 7.6）：
 * - 种子消息里的 earlier_user_message（`delivery`、`at` 属性照抄，ordinal 为 null）；
 * - 所有没有 excluded 的消息里 source=user、kind 是 user_message / user_reply / user_agent_action 的条目
 *   （含种子里合进来的那一批）。投递编号和时间按 `deliveries` 找：同种类、同正文的 source=user 投递，优先这个会话里
 *   在这条消息写入时送达的（`deliveredAt` 等于消息的 `createdAt`，D-163 同一个事务）；找不到时投递编号为 null，时间用批头的。
 * `deliveries` 给这个 Dot 的投递（至少这个会话和压缩链上之前几个会话里 source=user 的）。
 */
export function collectUserMessages(input: {
  messages: readonly DotMessage[];
  seedCount: number;
  nonce: string;
  deliveries: readonly Delivery[];
}): UserMessageSource[] {
  const out: UserMessageSource[] = [];
  const used = new Set<string>();
  const userDeliveries = input.deliveries.filter((d) => d.source === "user" && USER_MESSAGE_KINDS.includes(d.kind));
  const sorted = [...input.messages].sort((a, b) => a.ordinal - b.ordinal);
  for (const m of sorted) {
    if (m.excluded || m.role !== "user") continue;
    const text = messageText(m.message);
    if (text === null) continue;
    const env = parseEnvelope(text, input.nonce);
    const fallbackAt = env.batchAt ?? localTimeWithOffset(parseTime(m.createdAt));
    for (const it of env.items) {
      if (it.source !== "user") continue;
      if (it.kind === "earlier_user_message") {
        if (m.ordinal >= input.seedCount) continue;
        const id = it.attrs.delivery ?? null;
        if (id) used.add(id);
        out.push({ deliveryId: id, at: it.attrs.at ?? fallbackAt, text: it.body, ordinal: null });
        continue;
      }
      if (!USER_MESSAGE_KINDS.includes(it.kind)) continue;
      const candidates = userDeliveries.filter((d) => d.kind === it.kind && d.text === it.body && !used.has(d.id));
      const hit = candidates.find((d) => d.sessionId === m.sessionId && d.deliveredAt === m.createdAt) ?? candidates[0];
      if (hit) used.add(hit.id);
      out.push({
        deliveryId: hit?.id ?? null,
        at: hit ? localTimeWithOffset(parseTime(hit.createdAt)) : fallbackAt,
        text: it.body,
        ordinal: m.ordinal,
      });
    }
  }
  return out;
}

/** 旧会话种子里的上一份摘要（kind=compaction_summary 的条目正文，已转义的原样返回）；不是压缩出来的会话返回 null。 */
export function previousSummaryOf(messages: readonly DotMessage[], seedCount: number, nonce: string): string | null {
  const seeds = messages.filter((m) => m.ordinal < seedCount && !m.excluded).sort((a, b) => a.ordinal - b.ordinal);
  for (const m of seeds) {
    const text = messageText(m.message);
    if (text === null) continue;
    const it = parseEnvelope(text, nonce).items.find((x) => x.kind === "compaction_summary" && x.source === "dot");
    if (it) return it.body;
  }
  return null;
}

/** 种子里平台写的几项：序列化办法不再摘要它们（摘要单独作为 `<previous-summary>`，原话原样带过去）。 */
const SEED_ITEM_KINDS: readonly string[] = ["compaction", "compaction_summary", "earlier_user_message"];

/**
 * 给序列化办法的消息（m3-spec 7.5、7.9）：没有 excluded 的、beforeOrdinal 之前的消息，转成 pi 的 Message。
 * 种子消息去掉平台写的几项（介绍、摘要、原话、紧急压缩的提示），合进来的那一批原文留着；去掉后没有条目的种子整条不要。
 * beforeOrdinal：紧急压缩时是触发它的那段输入的开头（那段输入不进摘要，7.9）；其他时候 null。
 */
export function messagesForSummary(
  messages: readonly DotMessage[],
  opts: { seedCount: number; nonce: string; beforeOrdinal: number | null },
): Message[] {
  const out: Message[] = [];
  const sorted = [...messages].sort((a, b) => a.ordinal - b.ordinal);
  for (const m of sorted) {
    if (m.excluded) continue;
    if (opts.beforeOrdinal !== null && m.ordinal >= opts.beforeOrdinal) break;
    if (m.ordinal >= opts.seedCount) {
      out.push(m.message as Message);
      continue;
    }
    const stripped = stripSeedItems(m.message, opts.nonce);
    if (stripped) out.push(stripped);
  }
  return out;
}

function stripSeedItems(message: unknown, nonce: string): Message | null {
  const text = messageText(message);
  if (text === null) return null;
  const env = parseEnvelope(text, nonce);
  if (env.batchAt === null) return message as Message;
  const keep = env.items.filter((it) => !SEED_ITEM_KINDS.includes(it.kind));
  if (keep.length === 0) return null;
  const header = text.slice(0, env.headerEnd);
  const body = keep.map((it) => text.slice(it.start, it.end)).join("\n");
  const m = message as Message & { role: "user" | "system" };
  const rebuilt = `${header}${body}\n<<od:${nonce}:end>>`;
  if (m.role === "system") return { ...m, content: rebuilt };
  return { ...m, content: [{ type: "text", text: rebuilt }] } as Message;
}

// ================= 新会话的内容 =================

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** 复制一条原文（m3-spec 7.6）：board 清成 null；助手消息 usage 清零；placeholder 时读工具的结果换成占位。思考内容和签名原样。 */
function copyMessage(m: DotMessage, placeholder: boolean): DotMessageInput {
  const msg = structuredClone(m.message) as Record<string, unknown>;
  if (msg && typeof msg === "object") {
    if (msg.role === "assistant" && "usage" in msg) msg.usage = structuredClone(ZERO_USAGE);
    if (placeholder && msg.role === "toolResult" && typeof msg.toolName === "string" && READ_TOOL_NAMES.includes(msg.toolName)) {
      msg.content = [{ type: "text", text: readToolPlaceholder(msg.toolName) }];
      delete msg.details;
    }
  }
  return { role: m.role, message: msg, board: null };
}

/**
 * 紧急压缩一定带过去的那段输入真正从哪条开始（m3-spec 7.6"紧急压缩例外"）。`fromOrdinal` 是最后一条成功的助手回复之后，
 * 一轮中途超长或静默超长带工具调用时，那里是工具结果：发出这些调用的助手消息在它前面。只带工具结果的话，
 * 新会话里工具结果前面没有对应的调用（切点规则"不能切在工具结果上"），供应商会拒绝请求。
 * 所以那段输入以工具结果开头时往前找（跳过 excluded 的，不进种子）：中间的工具结果和它们前面的那条助手消息一起算进去。
 * 找不到助手消息（不该出现）时原样返回 fromOrdinal。
 */
export function emergencyStartOrdinal(messages: readonly DotMessage[], fromOrdinal: number, seedCount: number): number {
  const live = messages.filter((m) => !m.excluded && m.ordinal >= seedCount).sort((a, b) => a.ordinal - b.ordinal);
  const first = live.find((m) => m.ordinal >= fromOrdinal);
  if (!first || first.role !== "toolResult") return fromOrdinal;
  for (let i = live.length - 1; i >= 0; i--) {
    const m = live[i]!;
    if (m.ordinal >= fromOrdinal || m.role === "toolResult") continue;
    return m.role === "assistant" ? m.ordinal : fromOrdinal;
  }
  return fromOrdinal;
}

/**
 * 最新的那组工具结果（m3-spec 7.6"最新一条工具结果不换"）：最新一条工具结果和紧挨在它前面的工具结果，
 * 也就是最后一次（可能并行的）调用的全部结果。resume 时下一步要用的是它们全部，不只最后一条。
 */
function newestToolResultRun(sorted: readonly DotMessage[]): Set<number> {
  const run = new Set<number>();
  let i = sorted.length - 1;
  while (i >= 0 && sorted[i]!.role !== "toolResult") i--;
  for (; i >= 0 && sorted[i]!.role === "toolResult"; i--) run.add(sorted[i]!.ordinal);
  return run;
}

/** 截原话时往回找断点的范围（字，审查 leak-seed-clip-partial-value）。 */
export const USER_MESSAGE_CLIP_BACKOFF = 200;

/** 密钥、令牌、网址里常见的字：ASCII 字母、数字和 - _ . + / = ~ % :。连着的一串这种字当成一个词，不从中间截。 */
function isTokenChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x2d || code === 0x5f || code === 0x2e || code === 0x2b || code === 0x2f || code === 0x3d || code === 0x7e || code === 0x25 || code === 0x3a
  );
}

/**
 * 截原话的位置（审查 leak-seed-clip-partial-value）：先照 sliceHead 截到 max（不切开代理对）；截点正好落在一串
 * isTokenChar 的字中间时，往回找 USER_MESSAGE_CLIP_BACKOFF 个字以内最后一个不是这种字的字（空白、标点、汉字……），
 * 截在它后面；这个范围里找不到，就把这个范围整个丢掉（截在 max − USER_MESSAGE_CLIP_BACKOFF）。
 * 这样常见的令牌形状的密钥（全是这种字的一串）要么整个留下、要么整个不要，清除泄露时按完整的值就认得出
 * （比范围还长、开头在范围以前的一串除外）。别的形状的值（带空格、!@#$ 之类符号、跨行的）照样可能被截成半截：
 * 这些由清除泄露认截断说明前面的半截值来处理（secrets/purge.ts 的 CLIPPED_SUFFIXES、redact.ts 的 clippedSuffixes），
 * 所以截断说明 USER_MESSAGE_TRUNCATED_SUFFIX 必须紧跟在截下的文字后面。
 */
export function userMessageClipPoint(text: string, max: number): number {
  const end = sliceHead(text, max).length;
  if (end >= text.length || end === 0) return end;
  if (!isTokenChar(text.charCodeAt(end - 1)) || !isTokenChar(text.charCodeAt(end))) return end;
  const floor = Math.max(0, end - USER_MESSAGE_CLIP_BACKOFF);
  for (let i = end - 1; i >= floor; i--) {
    if (!isTokenChar(text.charCodeAt(i))) return i + 1;
  }
  return floor;
}

/**
 * 截一条原话：超过 2000 字截到 2000 字以内（截点见 userMessageClipPoint），末尾写说明。
 * 截过的（以说明结尾、去掉说明不超过 2000 字）原样返回：压缩链上一代代传，再截一次不变。
 */
export function clipUserMessage(text: string): string {
  if (text.length <= USER_MESSAGE_ITEM_MAX_CHARS) return text;
  if (text.endsWith(USER_MESSAGE_TRUNCATED_SUFFIX) && text.length - USER_MESSAGE_TRUNCATED_SUFFIX.length <= USER_MESSAGE_ITEM_MAX_CHARS) return text;
  return `${text.slice(0, userMessageClipPoint(text, USER_MESSAGE_ITEM_MAX_CHARS))}${USER_MESSAGE_TRUNCATED_SUFFIX}`;
}

/**
 * 选要带过去的原话（m3-spec 7.6）：去掉已经在保留原文里的（`keptOrdinals`）和重复的投递，从新往旧取，
 * 单条截到 2000 字，总长（截过的长度）不超过 maxChars，取不下就停；取到的按时间从旧到新排。
 */
export function selectUserMessages(sources: readonly UserMessageSource[], keptOrdinals: ReadonlySet<number>, maxChars: number): UserMessageSource[] {
  const seen = new Set<string>();
  const candidates = sources
    .map((s, i) => ({ s, i, t: parseTime(s.at) }))
    .filter(({ s }) => {
      if (s.ordinal !== null && keptOrdinals.has(s.ordinal)) return false;
      if (s.deliveryId) {
        if (seen.has(s.deliveryId)) return false;
        seen.add(s.deliveryId);
      }
      return true;
    })
    // 从新往旧：时间、序号（旧种子里的最旧）、给的顺序
    .sort((a, b) => b.t - a.t || (b.s.ordinal ?? -1) - (a.s.ordinal ?? -1) || b.i - a.i);
  const picked: typeof candidates = [];
  let total = 0;
  for (const c of candidates) {
    const text = clipUserMessage(c.s.text);
    if (total + text.length > maxChars) break;
    total += text.length;
    picked.push({ ...c, s: { ...c.s, text } });
  }
  return picked.reverse().map((c) => c.s);
}

/** 种子的各项（m3-spec 7.6），按顺序：平台的话、摘要、原话、紧急压缩的提示。 */
function seedItems(input: PrepareNewSessionInput, userMessages: readonly UserMessageSource[]): string[] {
  const n = input.nonce;
  const items = [
    renderItem(n, "platform", "compaction", {}, SEED_INTRO),
    renderItem(n, "dot", "compaction_summary", { from_dot: input.dotId, compaction: input.compactionId }, input.summary),
  ];
  for (const u of userMessages) items.push(renderItem(n, "user", "earlier_user_message", { delivery: u.deliveryId ?? "", at: u.at }, u.text));
  if (input.emergency && input.trigger === "emergency") items.push(renderItem(n, "platform", "compaction", {}, emergencyNote(input.emergency.summaryFrom)));
  return items;
}

/**
 * 把种子放到第一条原文前面。第一条原文是用户消息（一批）时合成一条（D-143 第 3 点，不让两条用户消息挨着）：
 * 以批头开头的，种子各项插在批头后面；不是的（不该出现），种子整批放在它的文字前面。否则种子单独一条用户消息。
 */
function placeSeed(nonce: string, now: number, items: readonly string[], copied: DotMessageInput[]): DotMessageInput[] {
  const first = copied[0];
  const firstMsg = first?.message as { role?: string; content?: unknown } | undefined;
  if (first && first.role === "user" && firstMsg?.role === "user") {
    const msg = firstMsg as { role: "user"; content: string | { type: string; text?: string }[] };
    const parts = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [...msg.content];
    const head = parts[0];
    const headText = head?.type === "text" && typeof head.text === "string" ? head.text : null;
    const env = headText === null ? null : parseEnvelope(headText, nonce);
    if (headText !== null && env && env.batchAt !== null) {
      parts[0] = { ...head!, text: `${headText.slice(0, env.headerEnd)}${items.join("\n")}\n${headText.slice(env.headerEnd)}` };
    } else {
      parts.unshift({ type: "text", text: `<<od:${nonce}:batch ${localTimeWithOffset(now)}>>\n${items.join("\n")}\n<<od:${nonce}:end>>` });
    }
    return [{ ...first, message: { ...msg, content: parts } }, ...copied.slice(1)];
  }
  const text = `<<od:${nonce}:batch ${localTimeWithOffset(now)}>>\n${items.join("\n")}\n<<od:${nonce}:end>>`;
  const seed: DotMessageInput = { role: "user", message: { role: "user", content: [{ type: "text", text }], timestamp: now }, board: null };
  return [seed, ...copied];
}

function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/**
 * 新会话的消息（m3-spec 7.6）：种子 + 从切点到存记忆那一批之前的原文（紧急压缩时再加触发它的那段输入）。
 * 估算到触发点时不保留普通的原文、重算；还到就失败。负载超过 MAX_SWAP_PAYLOAD_BYTES 时同样先不保留普通的原文，还超就失败。
 */
export function prepareNewSession(input: PrepareNewSessionInput): PrepareNewSessionResult {
  const sorted = [...input.messages].sort((a, b) => a.ordinal - b.ordinal);
  const em = input.emergency;
  // 紧急压缩的那段输入以工具结果开头时，连同发出调用的助手消息一起带（emergencyStartOrdinal）
  const emStart = em ? emergencyStartOrdinal(sorted, em.fromOrdinal, input.seedCount) : null;
  const bound = emStart ?? input.flushFromOrdinal;
  const emergencyKept = emStart === null ? [] : sorted.filter((m) => m.ordinal >= Math.max(emStart, input.seedCount) && !m.excluded);
  const emergencySet = new Set(emergencyKept.map((m) => m.ordinal));

  // 每条可能复制的消息先按复制后的样子准备好：读工具的结果换占位（最新那组工具结果、紧急压缩的那段输入不换）。
  // 切点也按复制后的大小算（findCutPoint 的 sizeOf），和 tokensAfter 用同一个数。
  const pool = [...cutCandidates(sorted, { seedCount: input.seedCount, beforeOrdinal: bound }), ...emergencyKept];
  const exempt = newestToolResultRun(pool);
  const copies = new Map<number, DotMessageInput>();
  for (const m of pool) copies.set(m.ordinal, copyMessage(m, !exempt.has(m.ordinal) && !emergencySet.has(m.ordinal)));
  const sizeOf = (m: DotMessage) => estimateMessageTokens(copies.get(m.ordinal)?.message ?? m.message);

  const cut = findCutPoint(sorted, { keepRecentTokens: input.keepRecentTokens, seedCount: input.seedCount, beforeOrdinal: bound, sizeOf });
  const regular = cut === null ? [] : sorted.filter((m) => m.ordinal >= cut && (bound === null || m.ordinal < bound) && !m.excluded);

  const sysTokens = estimateTextTokens(input.systemPrompt) + estimateTextTokens(JSON.stringify(input.tools));
  const otherBytes = input.otherPayloadBytes ?? utf8Bytes(JSON.stringify({ systemPrompt: input.systemPrompt, tools: input.tools })) + DEFAULT_PAYLOAD_MARGIN_BYTES;

  const build = (kept: readonly DotMessage[]) => {
    const all = [...kept, ...emergencyKept];
    const copied = all.map((m) => copies.get(m.ordinal)!);
    const keptOrdinals = new Set(all.map((m) => m.ordinal));
    const users = selectUserMessages(input.userMessages, keptOrdinals, input.userMessagesMaxChars);
    const messages = placeSeed(input.nonce, input.now, seedItems(input, users), copied);
    const msgTokens = messages.map((m) => estimateMessageTokens(m.message));
    const tokensAfter = sysTokens + msgTokens.reduce((a, b) => a + b, 0);
    // 紧急压缩时那段输入不参加"到触发点"的判断（m3-spec 7.6"紧急压缩例外"）：它原样带过去，放不下由 7.9 的"一次输入只试一次"处理。
    // 种子合进那段输入的第一条时，扣掉的是那一条复制后（没合种子）的大小，剩下的仍是种子。
    let emergencyTokens = 0;
    for (const m of emergencyKept) emergencyTokens += sizeOf(m);
    const checkTokens = tokensAfter - emergencyTokens;
    const payloadBytes = utf8Bytes(JSON.stringify(messages)) + otherBytes;
    const cutOrdinal = all[0]?.ordinal ?? null;
    return { messages, tokensAfter, checkTokens, payloadBytes, cutOrdinal, userMessageCount: users.length };
  };

  let r = build(regular);
  if (r.checkTokens >= input.triggerTokens && regular.length > 0) r = build([]);
  if (r.checkTokens >= input.triggerTokens) {
    return {
      ok: false,
      error: `压缩后仍超过触发点：系统提示词约 ${sysTokens}、摘要约 ${estimateTextTokens(input.summary)} token`,
    };
  }
  // 负载太大：先不保留普通的原文（紧急压缩时那段输入照样带上），还超就失败（m3-spec 7.6）。
  if (r.payloadBytes > MAX_SWAP_PAYLOAD_BYTES && regular.length > 0) r = build([]);
  if (r.payloadBytes > MAX_SWAP_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `压缩后新会话的内容约 ${Math.ceil(r.payloadBytes / 1024)} KiB，超过上限 ${MAX_SWAP_PAYLOAD_BYTES / 1024 / 1024} MiB`,
    };
  }
  return {
    ok: true,
    messages: r.messages,
    seedCount: 1,
    cutOrdinal: r.cutOrdinal,
    tokensAfter: r.tokensAfter,
    payloadBytes: r.payloadBytes,
    userMessageCount: r.userMessageCount,
  };
}
