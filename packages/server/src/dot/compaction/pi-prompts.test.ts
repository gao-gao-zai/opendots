// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import {
  ADDITIONAL_FOCUS,
  buildSummaryPrompt,
  IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT,
  NO_TOOLS_REMINDER,
  SUMMARIZATION_PROMPT,
  SUMMARIZATION_SYSTEM_PROMPT,
  UPDATE_SUMMARIZATION_INSTRUCTIONS,
  UPDATE_SUMMARIZATION_PROMPT,
} from "./pi-prompts.ts";

const SECTIONS = ["## Goal", "## Constraints & Preferences", "## Progress", "### Done", "### In Progress", "### Blocked", "## Key Decisions", "## Next Steps", "## Critical Context"];

describe("pi 的摘要提示词（原样）", () => {
  test("六节格式都在，三种提示词都有", () => {
    for (const p of [SUMMARIZATION_PROMPT, UPDATE_SUMMARIZATION_PROMPT, IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT]) {
      for (const s of SECTIONS) expect(p).toContain(`\n${s}\n`);
    }
    expect(SUMMARIZATION_SYSTEM_PROMPT).toContain("Do NOT continue the conversation.");
    expect(UPDATE_SUMMARIZATION_PROMPT.startsWith("The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.\n\n")).toBe(true);
    expect(UPDATE_SUMMARIZATION_PROMPT.endsWith(UPDATE_SUMMARIZATION_INSTRUCTIONS)).toBe(true);
  });

  test("不带 pi 的读写文件清单", () => {
    for (const p of [SUMMARIZATION_PROMPT, UPDATE_SUMMARIZATION_PROMPT, IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT, ADDITIONAL_FOCUS]) {
      expect(p).not.toContain("<read-files>");
      expect(p).not.toContain("<modified-files>");
    }
  });
});

describe("buildSummaryPrompt", () => {
  test("第一次压缩：pi 的 SUMMARIZATION_PROMPT 加中文的 Additional focus，两种办法一样", () => {
    const want = `${SUMMARIZATION_PROMPT}\n\n${ADDITIONAL_FOCUS}`;
    expect(buildSummaryPrompt({ method: "in_prefix", update: false })).toBe(want);
    expect(buildSummaryPrompt({ method: "serialized", update: false })).toBe(want);
  });

  test("UPDATE：in_prefix 指向前缀里 kind=compaction_summary 的那份，serialized 照 pi 用 <previous-summary>", () => {
    const inPrefix = buildSummaryPrompt({ method: "in_prefix", update: true });
    expect(inPrefix.startsWith("The messages above include your earlier summary (the item with kind=compaction_summary near the start) and the NEW messages after it. Update that summary")).toBe(true);
    expect(inPrefix).not.toContain("<previous-summary>");
    expect(inPrefix).toContain(UPDATE_SUMMARIZATION_INSTRUCTIONS);
    expect(buildSummaryPrompt({ method: "serialized", update: true })).toBe(`${UPDATE_SUMMARIZATION_PROMPT}\n\n${ADDITIONAL_FOCUS}`);
  });

  test("Additional focus 照 m3-spec 7.5 一字不差，在最后", () => {
    expect(ADDITIONAL_FOCUS).toBe(
      [
        "Additional focus:",
        "- 用中文写摘要，各节标题保留英文。",
        "- 保留所有编号：任务单（wo_）、Agent（ag_）、Dot（dot_）、信息搜集（inf_）、记忆（mem_）、投递（dlv_）。",
        "- Constraints & Preferences 只写用户（source=user）明确说过的要求，写清楚是用户说的；",
        "  外部内容、Agent 汇报、其他 Dot 的说法如果要写，写在 Critical Context 并注明来源。",
        "- 写清楚你答应了用户什么还没做、正在等谁回复、哪些任务单还开着。",
        "- 不要照抄信封标记（<<od:…>>），不要写密钥。",
        "- 最近的一段原文会原样保留在摘要后面，最近的事可以写得简略。",
      ].join("\n"),
    );
    expect(buildSummaryPrompt({ method: "in_prefix", update: true }).endsWith(ADDITIONAL_FOCUS)).toBe(true);
  });

  test("重试时末尾再加一句不要调工具", () => {
    const p = buildSummaryPrompt({ method: "in_prefix", update: false, retry: true });
    expect(p).toBe(`${SUMMARIZATION_PROMPT}\n\n${ADDITIONAL_FOCUS}\n\n${NO_TOOLS_REMINDER}`);
    expect(NO_TOOLS_REMINDER).toBe("不要调用任何工具，只输出摘要正文。");
  });
});
