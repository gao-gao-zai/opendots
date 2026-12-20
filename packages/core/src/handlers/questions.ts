// SPDX-License-Identifier: GPL-3.0-or-later
// 一次问几个问题的提问（m4-spec 5.7）：按 q0～q3 编号分别回答。
// 问题从请求的原生参数里数：Claude 的 AskUserQuestion（can_use_tool，input.questions，最多 4 个）、
// Codex 的 item/tool/requestUserInput（questions）。数不出来的当一个问题，照旧整段回答。
import type { Request } from "@opendots/contracts";

/** Claude 的 runner 只取前 4 个问题（claude-runner/src/permissions.ts 的 questionRequest）。 */
const CLAUDE_MAX_QUESTIONS = 4;

function questionList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const q of raw) {
    if (typeof q !== "object" || q === null) continue;
    const text = (q as { question?: unknown }).question;
    if (typeof text === "string") out.push(text);
  }
  return out;
}

/** 提问里的问题原文，按 q0、q1… 的顺序。不是这两种提问、或者数不出来时返回空数组。 */
export function questionsOf(r: Pick<Request, "kind" | "nativeMethod" | "nativeParams">): string[] {
  if (r.kind !== "agent_question" || typeof r.nativeParams !== "object" || r.nativeParams === null) return [];
  const p = r.nativeParams as { questions?: unknown; input?: { questions?: unknown } | null };
  if (r.nativeMethod === "can_use_tool") return questionList(p.input?.questions).slice(0, CLAUDE_MAX_QUESTIONS);
  if (r.nativeMethod === "item/tool/requestUserInput") return questionList(p.questions);
  return [];
}

/** 一行的开头是不是编号：q0: …、q0：…、q0. …、q0 …（大小写都认）。 */
const MARKER = /^\s*[qQ](\d+)(?:\s*[:：.．、)）]\s*|\s+|$)(.*)$/;

/** 远程入口检查敏感内容时，与分题解析使用完全相同的编号规则。 */
export function answerLine(line: string): string {
  return MARKER.exec(line)?.[2] ?? line;
}

export interface ParsedAnswers {
  /** 按 q0、q1… 编号的回答，去掉首尾空白。 */
  answers: Record<string, string>;
  /** 没回答（没写、或者写了空的）的编号。 */
  missing: number[];
  /** 超出问题个数、或者写了两遍的编号。 */
  invalid: string[];
}

/**
 * 把一段回答按编号拆开：每个编号另起一行，回答可以接着占几行，直到下一个编号。第一个编号前的文字不算。
 */
export function parseAnswers(text: string, count: number): ParsedAnswers {
  const parts = new Map<number, string[]>();
  const invalid: string[] = [];
  let cur: string[] | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = MARKER.exec(line);
    if (m) {
      const i = Number(m[1]);
      if (i >= count || parts.has(i)) {
        invalid.push(`q${m[1]}`);
        cur = null;
        continue;
      }
      cur = [m[2] ?? ""];
      parts.set(i, cur);
      continue;
    }
    cur?.push(line);
  }
  const answers: Record<string, string> = {};
  const missing: number[] = [];
  for (let i = 0; i < count; i++) {
    const v = (parts.get(i) ?? []).join("\n").trim();
    if (v) answers[`q${i}`] = v;
    else missing.push(i);
  }
  return { answers, missing, invalid };
}

/** 按编号的回答拼回一段文字（"q0: …"，每个一行），给存档、你的时间线和"用新消息回答"用。 */
export function formatAnswers(answers: Readonly<Record<string, string>>, count: number): string {
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const v = answers[`q${i}`];
    if (v !== undefined) lines.push(`q${i}: ${v}`);
  }
  return lines.join("\n");
}

/** 回答的写法，给 Dot 的提示和拒绝说明用。 */
export function answerFormatText(count: number): string {
  const example = Array.from({ length: count }, (_, i) => `q${i}: 第 ${i + 1} 个问题的回答`).join("\n");
  return `一共 ${count} 个问题，按顺序编号 q0～q${count - 1}，要分别回答：每个问题另起一行，以编号开头，一个回答可以接着占几行，直到下一个编号。例如：\n${example}`;
}
