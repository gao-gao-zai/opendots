// SPDX-License-Identifier: GPL-3.0-or-later
// 把一个会话的消息（buildTranscript 的结果）整理成对话里的一块块（设计稿 dot.html、chief.html）：
// - 你的消息：右边的浅灰气泡；
// - Dot 写的字：一段正文，没有头像和名字；总 Dot 用 work_order_create 下的单并成一张"下了 N 张任务单"的卡片；
// - Agent 汇报、Dot 发来的消息、总 Dot 下的单、信息搜集结果这类要你看的：折成一行的卡片，点开看全文；
// - 其余（平台的状态更新、巡检、Dot 调用的工具、思考、孤立的工具结果）：连着的并成一行"N 条状态更新 · M 个操作"，默认折起来；
// - 模型请求出错：显示出来，不折。
// 跨天的地方插一条日期。纯函数，渲染在 Thread.tsx。
import { parseEnvelope } from "../../lib/envelope.ts";
import type { EnvelopeItem } from "../../lib/envelope.ts";
import { textOf } from "../../lib/piMessage.ts";
import type { Block, TranscriptEntry, ViewMessage } from "../../lib/piMessage.ts";
import { dayKey } from "./time.ts";

export type ToolCallBlock = Extract<Block, { type: "toolCall" }>;

/** 折起来的那一行里的一条。 */
export type ThreadEvent =
  | { kind: "item"; key: string; at: string; excluded: boolean; item: EnvelopeItem }
  | { kind: "call"; key: string; at: string; excluded: boolean; call: ToolCallBlock; result: ViewMessage | undefined }
  | { kind: "thinking"; key: string; at: string; excluded: boolean; text: string; redacted: boolean }
  /** 认不出的：孤立的工具结果、system 消息、信封外的文字，整条照原样显示。 */
  | { kind: "message"; key: string; at: string; excluded: boolean; entry: TranscriptEntry; text?: string };

export interface DispatchCall {
  call: ToolCallBlock;
  result: ViewMessage | undefined;
}

export type ThreadBlock =
  | { type: "day"; key: string; at: string }
  | { type: "user"; key: string; at: string; excluded: boolean; item: EnvelopeItem }
  | { type: "dot"; key: string; at: string; excluded: boolean; text: string; dispatch: DispatchCall[]; model: string | null }
  | { type: "dispatch"; key: string; at: string; excluded: boolean; dispatch: DispatchCall[] }
  | { type: "events"; key: string; events: ThreadEvent[] }
  | { type: "report"; key: string; at: string; excluded: boolean; item: EnvelopeItem }
  | { type: "error"; key: string; at: string; message: ViewMessage };

/** 你说的话：显示成气泡。 */
const USER_KINDS = new Set(["user_message", "user_reply"]);

/** 要你看的投递：折成一行的卡片（Agent 汇报、Dot 之间的消息、任务单往来、信息搜集结果）。 */
export const REPORT_KINDS = new Set([
  "agent_report",
  "agent_no_report",
  "agent_error",
  "agent_question",
  "forwarded_report",
  "dot_mail",
  "work_order",
  "work_order_update",
  "work_order_result",
  "work_order_canceled",
  "info_result",
  "info_failed",
]);

/** 总 Dot 下单的工具：并成"下了 N 张任务单"。 */
export const DISPATCH_TOOL = "work_order_create";

/** nonce：本会话的信封标记，只认带它的分隔行（lib/envelope.ts）。 */
export function buildThread(entries: readonly TranscriptEntry[], nonce: string | null): ThreadBlock[] {
  const out: ThreadBlock[] = [];
  let lastDay = "";
  let group: Extract<ThreadBlock, { type: "events" }> | null = null;

  const dayBreak = (at: string, key: string) => {
    const day = dayKey(at);
    if (day && day !== lastDay) {
      lastDay = day;
      group = null;
      out.push({ type: "day", key: `day-${key}`, at });
    }
  };
  const push = (b: Exclude<ThreadBlock, { type: "day" | "events" }>) => {
    dayBreak(b.at, b.key);
    group = null;
    out.push(b);
  };
  const event = (e: ThreadEvent) => {
    dayBreak(e.at, e.key);
    if (!group) {
      group = { type: "events", key: `ev-${e.key}`, events: [] };
      out.push(group);
    }
    group.events.push(e);
  };

  for (const entry of entries) {
    const m = entry.message;
    const at = m.createdAt;
    const base = String(m.ordinal);
    const excluded = m.excluded;
    if (m.role === "assistant") {
      const text = m.blocks
        .filter((b): b is Extract<Block, { type: "text" }> => b.type === "text" && b.text.trim() !== "")
        .map((b) => b.text)
        .join("\n\n");
      const calls = m.blocks.filter((b): b is ToolCallBlock => b.type === "toolCall");
      const dispatch = calls.filter((c) => c.name === DISPATCH_TOOL).map((call) => ({ call, result: entry.results[call.id] }));
      if (text) push({ type: "dot", key: base, at, excluded, text, dispatch, model: m.model });
      else if (dispatch.length) push({ type: "dispatch", key: base, at, excluded, dispatch });
      m.blocks.forEach((b, i) => {
        const key = `${base}-${i}`;
        if (b.type === "thinking") event({ kind: "thinking", key, at, excluded, text: b.text, redacted: b.redacted });
        else if (b.type === "toolCall" && b.name !== DISPATCH_TOOL) event({ kind: "call", key, at, excluded, call: b, result: entry.results[b.id] });
        else if (b.type === "image" || b.type === "unknown") event({ kind: "message", key, at, excluded, entry });
      });
      if (m.stopReason === "error" || m.stopReason === "aborted") push({ type: "error", key: `${base}-err`, at, message: m });
      continue;
    }
    if (m.role === "user") {
      const raw = textOf(m);
      const parsed = parseEnvelope(raw, nonce);
      if (!parsed) {
        // 没有信封的（里程碑 1 之前的、直接写进去的）：照你的话显示
        if (raw.trim()) push({ type: "user", key: base, at, excluded, item: { source: "user", kind: "user_message", attrs: {}, text: raw } });
        if (m.blocks.some((b) => b.type === "image")) event({ kind: "message", key: `${base}-img`, at, excluded, entry });
        continue;
      }
      if (parsed.before.trim()) event({ kind: "message", key: `${base}-before`, at, excluded, entry, text: parsed.before });
      parsed.items.forEach((item, i) => {
        const key = `${base}-${i}`;
        if (item.source === "user" && USER_KINDS.has(item.kind)) push({ type: "user", key, at, excluded, item });
        else if (REPORT_KINDS.has(item.kind)) push({ type: "report", key, at, excluded, item });
        else event({ kind: "item", key, at, excluded, item });
      });
      if (parsed.after.trim()) event({ kind: "message", key: `${base}-after`, at, excluded, entry, text: parsed.after });
      continue;
    }
    event({ kind: "message", key: base, at, excluded, entry });
  }
  return out;
}

/** 一行里写几条状态更新、几个操作。 */
export function eventCounts(events: readonly ThreadEvent[]): { items: number; calls: number; thinking: number; other: number; errors: number } {
  const c = { items: 0, calls: 0, thinking: 0, other: 0, errors: 0 };
  for (const e of events) {
    if (e.kind === "item") c.items++;
    else if (e.kind === "call") {
      c.calls++;
      if (e.result?.isError) c.errors++;
    } else if (e.kind === "thinking") c.thinking++;
    else c.other++;
  }
  return c;
}

/** "状态：done" 这样的汇报状态（agent_report 的正文第一行）。 */
export function reportStatusOf(text: string): string | null {
  const m = /^状态：\s*(\S+)/m.exec(text);
  return m ? m[1]! : null;
}

/** 工具结果的 JSON（work_order_create 回来的 { workOrderId, status }）。不是 JSON 时为 null。 */
export function resultJson(result: ViewMessage | undefined): Record<string, unknown> | null {
  if (!result || result.isError) return null;
  try {
    const v: unknown = JSON.parse(textOf(result));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 工具调用的参数（对象）。 */
export function argsOf(call: ToolCallBlock): Record<string, unknown> {
  const a = call.args;
  return typeof a === "object" && a !== null && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
}

export function argString(call: ToolCallBlock, name: string): string | null {
  const v = argsOf(call)[name];
  return typeof v === "string" && v.trim() ? v : null;
}
