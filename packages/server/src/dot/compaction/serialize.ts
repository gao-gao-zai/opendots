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
 * 请求里的分隔标签：`<conversation>`、`</conversation>`、`<previous-summary>`、`</previous-summary>` 的开头
 * （`<` 和标签名之间可以有空白和 `/`，大小写不论）。
 */
const DELIMITER_TAG_RE = /<(\s*\/?\s*)(conversation|previous-summary)/gi;
/**
 * 行首的段名：`[User]`、`[Assistant]`、`[Assistant tool calls]`、`[Tool result]`、`[Platform]`（方括号里可以有空格，
 * 大小写不论；后面有没有冒号都算）。行首 = 正文开头，或者 \n、\r、U+2028、U+2029 之后，再跳过空格和制表符。
 */
const ROLE_LINE_RE = /^([ \t]*)\[(?=[ \t]*(?:user|assistant|assistant tool calls|tool result|platform)[ \t]*\])/gim;

/**
 * 把一段正文（别人写的：用户、Agent、外部内容、工具结果……）写进序列化的对话之前做的转义，固定的两条：
 * 1. 分隔标签的 `<` 后面加一个反斜杠：`</conversation>` → `<\/conversation>`，`<previous-summary>` → `<\previous-summary>`。
 *    正文就关不掉 `<conversation>`，也冒充不了 `<previous-summary>`。
 * 2. 行首段名的 `[` 前面加一个反斜杠：`[User]: …` → `\[User]: …`。正文里另起一行写的段名就不会被当成新的一段。
 * 只改这两处，别的字一个不动；转义过的再转义一次不变（`<\` 后面、行首的 `\` 后面都不再匹配）。
 * 摘要模型从系统提示词里知道带反斜杠的写法是转义（pi-prompts.ts 的 serializedTrustNote）。
 */
export function neutralizeForSummary(text: string): string {
  return text.replace(DELIMITER_TAG_RE, "<\\$1$2").replace(ROLE_LINE_RE, "$1\\[");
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
