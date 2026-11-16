// SPDX-License-Identifier: GPL-3.0-or-later AND MIT
// 改编自 pi-coding-agent 1.5.2（Copyright (c) 2025 Mario Zechner，MIT），dist/core/compaction/compaction.js 和 dist/core/compaction/utils.js。
// 照抄的部分：SUMMARIZATION_SYSTEM_PROMPT（utils.js）、SUMMARIZATION_PROMPT、UPDATE_SUMMARIZATION_INSTRUCTIONS、
// UPDATE_SUMMARIZATION_PROMPT（compaction.js），一字未改。
// OpenDots 的改动（m3-spec 7.5，GPL-3.0-or-later）：
// 1. 不追加 pi 的读写文件清单（<read-files>、<modified-files>，pi 的 formatFileOperations）：Dot 不读写文件，这里也就没有那一段。
// 2. 沿用前缀（in_prefix）时 UPDATE 版的开头改写成指向前缀里的上一份摘要（IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT）；序列化时照 pi 原样。
// 3. 末尾照 pi 的 customInstructions 写法加中文的 Additional focus（ADDITIONAL_FOCUS）。
// 另加：重试时末尾的一句提醒（NO_TOOLS_REMINDER，7.5 第 4 步）和拼提示词的 buildSummaryPrompt。

/** 序列化办法的系统提示词（pi 的 SUMMARIZATION_SYSTEM_PROMPT，原样）。 */
export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

/** 第一次压缩的摘要提示词（pi 的 SUMMARIZATION_PROMPT，原样）。 */
export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/** UPDATE 版的规则和格式（pi 的 UPDATE_SUMMARIZATION_INSTRUCTIONS，原样）。两种 UPDATE 提示词共用。 */
export const UPDATE_SUMMARIZATION_INSTRUCTIONS = `Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/** 已有上一份摘要时的提示词（pi 的 UPDATE_SUMMARIZATION_PROMPT，原样）：上一份摘要放在 `<previous-summary>` 里，序列化办法用。 */
export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}`;

// ---------------- 以下是 OpenDots 的改动（m3-spec 7.5） ----------------

/**
 * 沿用前缀（in_prefix）时的 UPDATE 版：上一份摘要已经在前缀开头的种子消息里（kind=compaction_summary 的条目），
 * 不再用 `<previous-summary>` 另发一遍，开头那句改成指向它，规则和格式照 pi。
 */
export const IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT = `The messages above include your earlier summary (the item with kind=compaction_summary near the start) and the NEW messages after it. Update that summary to incorporate the NEW messages.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}`;

/** 末尾的 Additional focus（照 pi 的 customInstructions 写法，内容是中文，m3-spec 7.5）。 */
export const ADDITIONAL_FOCUS = `Additional focus:
- 用中文写摘要，各节标题保留英文。
- 保留所有编号：任务单（wo_）、Agent（ag_）、Dot（dot_）、信息搜集（inf_）、记忆（mem_）、投递（dlv_）。
- Constraints & Preferences 只写用户（source=user）明确说过的要求，写清楚是用户说的；
  外部内容、Agent 汇报、其他 Dot 的说法如果要写，写在 Critical Context 并注明来源。
- 写清楚你答应了用户什么还没做、正在等谁回复、哪些任务单还开着。
- 不要照抄信封标记（<<od:…>>），不要写密钥。
- 最近的一段原文会原样保留在摘要后面，最近的事可以写得简略。`;

/** 第一次失败后重试时，提示词末尾加的一句（m3-spec 7.5 第 4 步）。 */
export const NO_TOOLS_REMINDER = "不要调用任何工具，只输出摘要正文。";

/** 两种办法（m3-spec 7.5）：沿用前缀，或者照 pi 把对话序列化成文字。 */
export type SummaryPromptMethod = "in_prefix" | "serialized";

export interface SummaryPromptOptions {
  method: SummaryPromptMethod;
  /** 旧会话本身是压缩出来的、开头有上一份摘要时为 true：用 UPDATE 版。 */
  update: boolean;
  /** 重试时为 true：末尾再加 NO_TOOLS_REMINDER。 */
  retry?: boolean;
}

/**
 * 拼摘要提示词：基本提示词（第一次用 SUMMARIZATION_PROMPT；UPDATE 版 in_prefix 用改写的开头，serialized 照 pi 原样），
 * 加 `\n\n` + ADDITIONAL_FOCUS（pi 的 `${basePrompt}\n\nAdditional focus: …` 写法），重试时再加 `\n\n` + NO_TOOLS_REMINDER。
 * in_prefix 时它就是影子 Agent 末尾那条平台通知的正文；serialized 时它接在 `<conversation>`、`<previous-summary>` 后面
 * （见 summarize-serialized.ts 的 buildSerializedPromptText）。
 */
export function buildSummaryPrompt(opts: SummaryPromptOptions): string {
  const base = !opts.update
    ? SUMMARIZATION_PROMPT
    : opts.method === "in_prefix"
      ? IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT
      : UPDATE_SUMMARIZATION_PROMPT;
  let text = `${base}\n\n${ADDITIONAL_FOCUS}`;
  if (opts.retry) text += `\n\n${NO_TOOLS_REMINDER}`;
  return text;
}
