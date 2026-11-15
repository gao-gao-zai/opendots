// SPDX-License-Identifier: GPL-3.0-or-later
// 文档按章节读（m1-spec 6.5，D-99）：Markdown 按 `#` 标题切分，纯文本按空行分段，章节编号形如 1、1.2、1.2.1。
import { matchAny } from "./glob.ts";

export interface DocSection {
  /** 章节编号；Markdown 第一个标题之前的内容为 "0"。 */
  number: string;
  title: string;
  /** Markdown 标题级别（1–6）；纯文本段落为 1；开头部分为 0。 */
  level: number;
  /** 本节（含子章节）在原文里的起止位置。 */
  start: number;
  end: number;
}

/** 是不是文档（6.5 的规则：默认规则加上项目在网页上的调整）。 */
export function isDocPath(rel: string, docRules: readonly string[]): boolean {
  return matchAny(docRules, rel);
}

export function isMarkdownPath(rel: string): boolean {
  return /\.(md|markdown|mdx|mdown|mkd)$/i.test(rel);
}

interface Heading {
  level: number;
  title: string;
  start: number;
}

/** ATX 标题（`# 标题`），跳过围栏代码块里的。 */
function headings(text: string): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  let pos = 0;
  for (const line of text.split("\n")) {
    const start = pos;
    pos += line.length + 1;
    const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fm) {
      const marker = (fm[1] as string)[0] as string;
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*[ \t]*\r?$/.exec(line);
    if (!m) continue;
    const title = (m[2] ?? "").replace(/[ \t]+#+$/, "").trim();
    out.push({ level: (m[1] as string).length, title, start });
  }
  return out;
}

export function splitMarkdown(text: string): DocSection[] {
  const hs = headings(text);
  const sections: DocSection[] = [];
  const firstStart = hs[0]?.start ?? text.length;
  if (text.slice(0, firstStart).trim() !== "") {
    sections.push({ number: "0", title: "（开头）", level: 0, start: 0, end: firstStart });
  }
  // 编号：栈里是还没结束的祖先章节，每个记着自己的子章节数
  const root = { children: 0 };
  const stack: { level: number; n: number; node: { children: number } }[] = [];
  hs.forEach((h, i) => {
    while (stack.length > 0 && (stack[stack.length - 1] as { level: number }).level >= h.level) stack.pop();
    const parent = stack.length > 0 ? (stack[stack.length - 1] as { node: { children: number } }).node : root;
    parent.children++;
    const node = { children: 0 };
    stack.push({ level: h.level, n: parent.children, node });
    let end = text.length;
    for (let j = i + 1; j < hs.length; j++) {
      const next = hs[j] as Heading;
      if (next.level <= h.level) {
        end = next.start;
        break;
      }
    }
    sections.push({ number: stack.map((s) => s.n).join("."), title: h.title || "（无标题）", level: h.level, start: h.start, end });
  });
  return sections;
}

/** 纯文本：按空行分段，每段一个编号。 */
export function splitParagraphs(text: string): DocSection[] {
  const sections: DocSection[] = [];
  const re = /\r?\n[ \t]*\r?\n/g;
  let last = 0;
  const push = (start: number, end: number) => {
    const body = text.slice(start, end);
    if (body.trim() === "") return;
    const first = body.trim().split(/\r?\n/)[0] ?? "";
    sections.push({ number: String(sections.length + 1), title: first.length > 60 ? `${first.slice(0, 60)}…` : first, level: 1, start, end });
  };
  for (const m of text.matchAll(re)) {
    push(last, m.index);
    last = m.index + m[0].length;
  }
  push(last, text.length);
  return sections;
}

export function splitDoc(rel: string, text: string): DocSection[] {
  return isMarkdownPath(rel) ? splitMarkdown(text) : splitParagraphs(text);
}

/** 标题目录：每节一行，按级别缩进，带字数。 */
export function renderToc(sections: readonly DocSection[], text: string): string {
  const minLevel = Math.min(...sections.filter((s) => s.level > 0).map((s) => s.level), 6);
  return sections
    .map((s) => {
      const depth = s.level === 0 ? 0 : s.level - minLevel;
      const chars = Array.from(text.slice(s.start, s.end)).length;
      return `${"  ".repeat(Math.max(0, depth))}${s.number} ${s.title}（${chars} 字）`;
    })
    .join("\n");
}

/** 直接子章节（截断时提示可以往下读）。 */
export function childSections(sections: readonly DocSection[], number: string): DocSection[] {
  const depth = number.split(".").length;
  return sections.filter((s) => s.number.startsWith(`${number}.`) && s.number.split(".").length === depth + 1);
}
