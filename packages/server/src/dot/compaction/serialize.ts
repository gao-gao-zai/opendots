// SPDX-License-Identifier: GPL-3.0-or-later AND MIT
// 改编自 pi-coding-agent 1.5.2（Copyright (c) 2025 Mario Zechner，MIT），dist/core/compaction/utils.js（serializeConversation、
// truncateForSummary、TOOL_RESULT_MAX_CHARS）和 dist/core/tools/truncate.js（sliceHead 和它用的两个代理对判断）。
// OpenDots 的改动（m3-spec 7.5，GPL-3.0-or-later）：
// 1. pi 只认 user、assistant、toolResult 三种消息；OpenDots 只含平台通知的批次可能是 system 角色，这里加一种：
//    system 消息写成 `[Platform]: …`（正文用 pi-ai 的 getSystemMessageText，含 sections）。
// 2. 可选的开头一行（startsMidTurn）：序列化办法从新往旧取的一段从一轮中间开始时加（MID_TURN_NOTE，7.5 最后一段）。
// 3. 去掉 pi 的 convertToLlm 那一步：OpenDots 存的就是 pi-ai 的 Message，没有 pi-coding-agent 自己的消息类型。
// 4. 每段正文写进去之前先过 neutralizeForSummary（审查 inject-serialized-summary-breakout）：正文里的
//    `<conversation>`、`</conversation>`、`<previous-summary>`、`</previous-summary>` 和行首的 `[User]` 这类段名，
//    改成不能当分隔符、不能另起一段的写法。规则见 neutralizeForSummary。
import { contentText, getSystemMessageText, type Message } from "@earendil-works/pi-ai";

// ---------------- 照抄 pi 的 tools/truncate.js ----------------

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Returns at most the first `maxUnits` UTF-16 code units of `text`, without splitting a surrogate pair. */
export function sliceHead(text: string, maxUnits: number): string {
  const end = Math.max(0, maxUnits);
  // A lone high surrogate before the cut would be invalid UTF-16; keep the whole character out instead.
  return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end)) ? text.slice(0, end - 1) : text.slice(0, end);
}

// ---------------- 照抄 pi 的 compaction/utils.js ----------------

/** Maximum characters for a tool result in serialized summaries. */
export const TOOL_RESULT_MAX_CHARS = 2000;

/**
 * Truncate text to a maximum character length for summarization.
 * Keeps the beginning and appends a truncation marker.
 */
export function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const truncatedChars = text.length - maxChars;
  return `${sliceHead(text, maxChars)}\n\n[... ${truncatedChars} more characters truncated]`;
}

// ---------------- OpenDots：正文里的分隔符和段名（审查 inject-serialized-summary-breakout） ----------------

/**
 * 比较名字之前先"折叠"：NFKC（全角字母、全角括号、数学字母……变回普通的）、去掉看不见的字（\p{Cf}：零宽空格、
 * 软连字符、BOM……）、小写、各种横线当 `-`、连着的空白当一个空格，再把常见的西里尔、希腊形近字母换成拉丁字母。
 * 只用来判断"是不是分隔标签、段名"，正文本身不改。形近字只收了拼这几个名字会用到的，不求全。
 */
const CONFUSABLES: Record<string, string> = {
  // 西里尔：а с е і ј о р ѕ у х һ ԁ ԛ ԝ т п г，亚美尼亚 ս；希腊：α ε ι κ ν ο ρ τ υ μ
  "\u0430": "a", "\u0441": "c", "\u0435": "e", "\u0456": "i", "\u0458": "j", "\u043e": "o", "\u0440": "p", "\u0455": "s", "\u0443": "y", "\u0445": "x", "\u04bb": "h", "\u0501": "d", "\u051b": "q", "\u051d": "w", "\u0442": "t", "\u043f": "n", "\u0433": "r", "\u057d": "u", "\u03b1": "a", "\u03b5": "e", "\u03b9": "i", "\u03ba": "k", "\u03bd": "v", "\u03bf": "o", "\u03c1": "p", "\u03c4": "t", "\u03c5": "u", "\u03bc": "u",
};
function foldName(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .toLowerCase()
    .replace(/\p{Pd}/gu, "-")
    .replace(/[\u0100-\uffff]/g, (c) => CONFUSABLES[c] ?? c)
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * 分隔标签的开头：`<`（或全角 `＜`、小号 `﹤`），后面可以有空白、看不见的字、任意个 `/`（或全角 `／`、`⁄`、`∕`），
 * 再接一串字母（中间可以夹看不见的字和横线）。这串字折叠后以 conversation 或 previous-summary 开头才算。
 */
const DELIMITER_TAG_RE = /([<＜﹤])([\s\p{Cf}/／⁄∕]*)([\p{L}\p{M}\p{N}\p{Pd}\p{Cf}]{1,64})/gu;
const DELIMITER_NAMES = ["conversation", "previous-summary"];
/**
 * 行首的段名：行首 = 正文开头，或者 \n、\r、\v、\f、U+0085、U+2028、U+2029 之后，再跳过空白（含 NBSP、全角空格）和
 * 看不见的字；接着是方括号（`[`、全角 `［`、`【`、`〔`），里面的字折叠后（空白连着算一个）是 user、assistant、
 * assistant tool calls、tool result、platform 之一，再接右括号（`]`、`］`、`】`、`〕`）。后面有没有冒号都算。
 */
const ROLE_LINE_RE = /(?<=^|[\n\r\v\f\u0085\u2028\u2029])([\p{Zs}\t\p{Cf}]*)([[［【〔])([^\]］】〕\n\r\v\f\u0085\u2028\u2029]{1,64})(?=[\]］】〕])/gu;
const ROLE_NAMES = new Set(["user", "assistant", "assistant tool calls", "tool result", "platform"]);

/**
 * 把一段正文（别人写的：用户、Agent、外部内容、工具结果……）写进序列化的对话之前做的转义，固定的两条：
 * 1. 分隔标签的 `<` 后面加一个反斜杠：`</conversation>` → `<\/conversation>`，`<previous-summary>` → `<\previous-summary>`。
 *    正文就关不掉 `<conversation>`，也冒充不了 `<previous-summary>`。全角、夹着零宽字、形近字母、`<//` 这些变体一样处理。
 * 2. 行首段名的括号前面加一个反斜杠：`[User]: …` → `\[User]: …`。正文里另起一行写的段名就不会被当成新的一段。
 *    全角括号、全角字母、前面是 NBSP 或全角空格、名字里多几个空格这些变体一样处理。
 * 只改这两处，别的字一个不动；转义过的再转义一次不变（`<` 后面紧跟 `\`、括号前面紧跟 `\` 的都不再匹配）。
 * 摘要模型从系统提示词里知道带反斜杠的写法是转义（pi-prompts.ts 的 serializedTrustNote）。
 */
export function neutralizeForSummary(text: string): string {
  return text
    .replace(DELIMITER_TAG_RE, (m, lt: string, mid: string, name: string) => {
      const folded = foldName(name);
      return DELIMITER_NAMES.some((n) => folded.startsWith(n)) ? `${lt}\\${mid}${name}` : m;
    })
    .replace(ROLE_LINE_RE, (m, lead: string, open: string, label: string) => (ROLE_NAMES.has(foldName(label)) ? `${lead}\\${open}${label}` : m));
}

/** 序列化的文字从一轮中间开始时加在最前面的一行（OpenDots，m3-spec 7.5）。 */
export const MID_TURN_NOTE = "[Platform]: 下面的对话从一轮中间开始，更早的内容见上一份摘要，没有摘要的已经丢掉。";

export interface SerializeOptions {
  /** 这一段从一轮中间开始（第一条不是一批）：开头加 MID_TURN_NOTE。 */
  startsMidTurn?: boolean;
}

/**
 * Serialize LLM messages to text for summarization.
 * This prevents the model from treating it as a conversation to continue.
 *
 * Tool results are truncated to keep the summarization request within
 * reasonable token budgets. Full content is not needed for summarization.
 *
 * Thinking is omitted. Providers return summaries of the real reasoning, and
 * replayed thinking is often not part of the model's live context: for example,
 * a block that does not match its request is dropped. Including it can make the
 * summarization request larger than the context it summarizes. Visible text,
 * tool calls, and tool results record what happened.
 *
 * OpenDots：system 消息写成 `[Platform]: …`；startsMidTurn 时开头加 MID_TURN_NOTE；
 * 每段正文先过 neutralizeForSummary（工具结果是截短之后）。
 */
export function serializeConversation(messages: readonly Message[], opts: SerializeOptions = {}): string {
  const parts: string[] = [];
  if (opts.startsMidTurn) parts.push(MID_TURN_NOTE);
  for (const msg of messages) {
    if (msg.role === "user") {
      const content = contentText(msg.content, "");
      if (content) parts.push(`[User]: ${neutralizeForSummary(content)}`);
    } else if (msg.role === "system") {
      // OpenDots：只含平台通知的批次（m1-spec 3.4）。
      const content = getSystemMessageText(msg);
      if (content) parts.push(`[Platform]: ${neutralizeForSummary(content)}`);
    } else if (msg.role === "assistant") {
      const toolCalls: string[] = [];
      for (const block of msg.content) {
        if (block.type === "toolCall") {
          const args = block.arguments;
          const argsStr = Object.entries(args)
            .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
            .join(", ");
          toolCalls.push(`${block.name}(${argsStr})`);
        }
      }
      if (msg.content.some((block) => block.type === "text")) {
        parts.push(`[Assistant]: ${neutralizeForSummary(contentText(msg.content))}`);
      }
      if (toolCalls.length > 0) {
        parts.push(`[Assistant tool calls]: ${neutralizeForSummary(toolCalls.join("; "))}`);
      }
    } else if (msg.role === "toolResult") {
      const content = contentText(msg.content, "");
      if (content) {
        parts.push(`[Tool result]: ${neutralizeForSummary(truncateForSummary(content, TOOL_RESULT_MAX_CHARS))}`);
      }
    }
  }
  return parts.join("\n\n");
}
