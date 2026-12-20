// SPDX-License-Identifier: GPL-3.0-or-later
import { answerLine } from "@opendots/core";
import type { Agent, BotCard, Request } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

export const noSecrets = /(?:\b(?:sk-|ghp_|odt_|ods_|AKIA)[\w-]{8,}|\d{5,}:[\w-]{16,}|bearer\s+\S+|(?:password|api[_-]?key|secret|token|口令|密码|验证码)\s*[:=：]\s*\S+|-----BEGIN .*KEY-----|^\d{4,8}$)/i;

export function sensitiveAnswer(text: string) {
  return noSecrets.test(text) || text.split(/\r?\n/).some(line =>
    noSecrets.test(answerLine(line).trim()));
}

// A resumed message can start a new billed turn. Only answer a live callback.
// Native MCP decisions and secret prompts always stay on the controller.
export function remoteQuestion(store: ReadStore, a: Agent, r: Request) {
  if (r.kind !== "agent_question" || r.responseCapability !== "live" || !r.hasFullText ||
      !a.sessionLoaded || !["running", "waiting"].includes(a.status) || r.generation !== a.generation ||
      !r.turnId || r.turnId !== a.currentTurnId || r.agentId !== a.id) return false;
  const turn = store.get("agentTurns", r.turnId);
  if (!turn || turn.status !== "running" || turn.agentId !== a.id || turn.workOrderId !== a.workOrderId) return false;
  const p = r.nativeParams as { questions?: unknown; toolName?: unknown; input?: { questions?: unknown } } | null;
  const qs = r.nativeMethod === "item/tool/requestUserInput" ? p?.questions :
    r.nativeMethod === "can_use_tool" && p?.toolName === "AskUserQuestion" ? p.input?.questions : null;
  return Array.isArray(qs) && qs.length > 0 && qs.every(q => q && typeof q.question === "string" &&
    !q.isSecret && !/^mcp_tool_call_approval(?:_|$)/.test(q.id));
}

// Only complete, sanitized fields enter the renderer. Preview frames never carry
// callbacks or fragments of an approval. Keep starts on UTF-16 boundaries.
export function previews(card: BotCard) {
  const body = card.lines.join("\n");
  if (!body || card.buttons.length) return [card.title];
  const frames: string[] = [];
  for (const size of [96, 384]) {
    const part = body.slice(0, size).replace(/[\uD800-\uDBFF]$/, "");
    frames.push(card.title + "\n" + part);
    if (size >= body.length) break;
  }
  return frames;
}

export const qqEscape = (s: string) => s.replace(/[\\\x60*_{}[\]()<>#+.!|~-]/g, "\\$&");

// Recognize closed fenced blocks only. No user HTML, link targets, inline
// Markdown, arbitrary language attributes or projected tool calls.
export function render(text: string, heading: string) {
  const entities = [{ type: "bold", offset: 0, length: heading.length }];
  const fences = /^\x60{3}([\w+-]{0,24})[ \t]{0,8}\n([\s\S]*?)^\x60{3}[ \t]{0,8}(?=\n|$)/gm;
  let plain = heading;
  let markdown = qqEscape(heading);
  let last = heading.length;
  for (const match of text.matchAll(fences)) {
    const code = match[2];
    if (match.index < last || !code || code.includes("\x60\x60\x60")) continue;
    const prefix = text.slice(last, match.index);
    plain += prefix;
    const source = code.slice(0, -1);
    if (source.length) entities.push({ type: "pre", offset: plain.length, length: source.length });
    plain += source;
    markdown += qqEscape(prefix) + match[0];
    last = match.index + match[0].length;
  }
  const tail = text.slice(last);
  return { plain: plain + tail, entities, markdown: markdown + qqEscape(tail) };
}

// Preserve fenced code across pages without counting synthetic delimiters as
// source text. Opaque user input cannot change the final-page action policy.
export function pages(text: string, limit = 900) {
  const out: string[] = [];
  let page = "";
  let fence = "";
  for (const line of text.split("\n")) {
    const opening = !fence && /^\x60{3}[\w+-]{0,24}[ \t]{0,8}$/.test(line);
    const closing = fence && /^\x60{3}[ \t]{0,8}$/.test(line);
    let rest = line;
    const flush = () => {
      out.push(page + (fence ? "\n\x60\x60\x60" : ""));
      page = fence;
    };
    if (page && page.length + line.length + 1 > limit && page !== fence &&
        (line.length <= limit || page.length > limit - 3)) flush();
    while (page.length + rest.length + 1 > limit) {
      const slice = rest.slice(0, limit - page.length - 1).replace(/[\uD800-\uDBFF]$/, "");
      page += (page ? "\n" : "") + slice;
      rest = rest.slice(slice.length);
      flush();
    }
    page += (page ? "\n" : "") + rest;
    if (opening) fence = line;
    if (closing) fence = "";
  }
  if (page) out.push(page);
  return out;
}
