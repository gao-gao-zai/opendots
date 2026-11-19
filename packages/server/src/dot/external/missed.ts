// SPDX-License-Identifier: GPL-3.0-or-later
// 中断后补说明（m5-spec 2.10）：大脑进程崩溃、OpenDots 重启、一轮被打断时，可能出现命令已经提交了、模型却没看到结果。
// 找法：查上一轮时间段里、actor=dot、命令编号前缀是本会话的命令（回执表，store.dotCommands），减去对话记录里已经有结果的，
// 下一批的第一项加一条平台说明（content.ts 的 missedResultsItem）。重启以后内存里什么都没有，全靠库里的这两样，所以：
// - 送进对话记录的工具结果带上它对应的命令编号（toolResult 消息的 opendots.commandId，运行时在 MCP 调用和工具结果之间对上）；
// - 带着补说明送达的那一批记下说明过的命令编号（user 消息的 opendots.missedCommandIds），重启后不再说第二遍。
// 没带编号的工具结果（对不上的、旧的记录）按工具名数：上一轮时间段里每有一条没出错的同名结果，抵掉一条最早的同名命令。
import type { DotMessage, DotTurn } from "@opendots/contracts";
import type { DotCommandRecord } from "../../types.ts";
import { isMutatingTool, toolOfCommandType, toolResultText } from "../tools.ts";

/** 一条补说明的操作：命令编号、工具名、结果的文字（截到 500 字）。 */
export interface MissedCall {
  commandId: string;
  name: string;
  text: string;
}

/** 补说明里每个操作的结果最多写多少字。 */
export const MISSED_TEXT_MAX = 500;

/** 消息上平台自己记的东西（不是对方的内容）：工具结果对应的命令编号、补说明过的命令编号。 */
interface OpendotsTags {
  commandId?: unknown;
  missedCommandIds?: unknown;
}

function tagsOf(m: Pick<DotMessage, "message">): OpendotsTags | null {
  const o = (m.message as { opendots?: unknown } | null)?.opendots;
  return o && typeof o === "object" ? (o as OpendotsTags) : null;
}

/**
 * 上一轮的时间段从哪里开始（重启后用）：从最近的一轮往前，跳过压缩那一轮（它不跑工具），连着的没正常结束的轮次（没结束的、
 * 记了 errorKind 的）里最早那一轮的开始时间；最近一轮正常结束了返回 null（没有要补的）。turns 按 startedAt 从新到旧。
 */
export function missedWindowStart(turns: readonly Pick<DotTurn, "startedAt" | "endedAt" | "errorKind" | "purpose">[]): string | null {
  let since: string | null = null;
  for (const t of turns) {
    if (t.purpose === "compaction_summary") continue;
    if (t.endedAt !== null && t.errorKind === null) break;
    since = t.startedAt;
  }
  return since;
}

/**
 * 执行过、模型却可能没看到结果的操作（m5-spec 2.10）。
 * - commands：这个会话 since 及以后被接受的命令（按接受的先后）；
 * - rows：这个会话的对话记录；
 * - known：这个进程里执行时给出的结果文字（按命令编号），没有的按回执里的结果重写一遍（toolResultText）。
 */
export function missedCalls(commands: readonly DotCommandRecord[], rows: readonly DotMessage[], sinceMs: number, known: ReadonlyMap<string, string> = new Map()): MissedCall[] {
  const seen = new Set<string>();
  const untagged = new Map<string, number>();
  for (const r of rows) {
    const tags = tagsOf(r);
    if (typeof tags?.commandId === "string") seen.add(tags.commandId);
    if (Array.isArray(tags?.missedCommandIds)) for (const id of tags.missedCommandIds) if (typeof id === "string") seen.add(id);
    // 没带编号、没出错的改动类工具结果：按工具名数（只数这一段时间里的）。
    const m = r.message as { role?: unknown; toolName?: unknown; isError?: unknown; timestamp?: unknown } | null;
    if (tags?.commandId === undefined && m?.role === "toolResult" && m.isError !== true && typeof m.toolName === "string" && isMutatingTool(m.toolName)) {
      const at = typeof m.timestamp === "number" ? m.timestamp : Date.parse(r.createdAt);
      if (at >= sinceMs) untagged.set(m.toolName, (untagged.get(m.toolName) ?? 0) + 1);
    }
  }
  const out: MissedCall[] = [];
  for (const c of commands) {
    if (seen.has(c.commandId)) continue;
    const name = toolOfCommandType(c.commandType) ?? c.commandType;
    const n = untagged.get(name) ?? 0;
    if (n > 0) {
      untagged.set(name, n - 1);
      continue;
    }
    const text = known.get(c.commandId) ?? toolResultText(name, c.result, null);
    out.push({ commandId: c.commandId, name, text: text.slice(0, MISSED_TEXT_MAX) });
  }
  return out;
}
