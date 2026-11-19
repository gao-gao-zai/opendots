// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的上下文用量（m5-spec 2.11）：实际上限、触发点、硬线，和读数未知时 OpenDots 自己的估算。
// 公式和 core 的 externalUsageLimits（handlers/compaction.ts）一样：决策函数核对"效果不好"、运行时判断什么时候压缩用的是同一个数。
import type { DotMessage, DotSession, Settings } from "@opendots/contracts";
import { estimateMessageTokens } from "../compaction/cut-point.ts";
import { estimateTextTokens } from "../stream.ts";

/** Codex 内置提示词和工具定义的固定开销的默认值（m5-spec 2.11，V1C）。 */
export const CODEX_BASE_OVERHEAD_TOKENS = 15_000;

/** 还没有真实读数时的固定开销：Codex 15000；Claude 1000 + 1.15 × 工具清单 JSON 的估算（V26）。 */
export function defaultBaseOverhead(kind: "codex" | "claude", tools: readonly unknown[]): number {
  if (kind === "codex") return CODEX_BASE_OVERHEAD_TOKENS;
  return 1000 + Math.ceil(1.15 * estimateTextTokens(JSON.stringify(tools)));
}

export interface UsageLimits {
  /** 实际上限 = min(窗口, 对方自动压缩的阈值)；都不知道为 null。 */
  limit: number | null;
  /** 触发点 = min(warnAbsoluteTokens, floor(实际上限 × warnFraction))。 */
  trigger: number;
  /** 硬线 = floor(实际上限 × hardFraction)；不知道上限为 null。 */
  hard: number | null;
}

/** 窗口优先用 brain.contextWindow（你手动覆盖的），否则用对方上报的。 */
export function usageLimits(settings: Pick<Settings, "usage">, session: Pick<DotSession, "brain" | "contextWindow" | "autoCompactLimit">): UsageLimits {
  const u = settings.usage;
  const window = (session.brain.kind !== "api" ? session.brain.contextWindow : null) ?? session.contextWindow;
  const known = [window, session.autoCompactLimit].filter((n): n is number => n !== null && n > 0);
  const limit = known.length > 0 ? Math.min(...known) : null;
  if (limit === null) return { limit: null, trigger: u.warnAbsoluteTokens, hard: null };
  return { limit, trigger: Math.min(u.warnAbsoluteTokens, Math.floor(limit * u.warnFraction)), hard: Math.floor(limit * u.hardFraction) };
}

/** 对话记录里对方压缩的标记消息（m5-spec 2.9）：role=system，带 opendots.brainCompaction。 */
export function isBrainCompactionMarker(m: Pick<DotMessage, "message">): boolean {
  const msg = m.message as { opendots?: { brainCompaction?: unknown } } | null;
  return msg?.opendots?.brainCompaction === true;
}

/**
 * OpenDots 自己的估算（m5-spec 2.11）：固定开销 + 系统提示词 + 上次压缩以来记下的消息（开头内容、补发都在消息里）。
 * "上次压缩以来"：最后一条对方压缩的标记之后的消息；没有标记就是整个会话。排除了的消息不算。
 */
export function estimateSessionTokens(input: { baseOverhead: number; systemPrompt: string; rows: readonly DotMessage[] }): number {
  let from = 0;
  for (let i = input.rows.length - 1; i >= 0; i--) {
    if (isBrainCompactionMarker(input.rows[i]!)) {
      from = i + 1;
      break;
    }
  }
  let total = input.baseOverhead + estimateTextTokens(input.systemPrompt);
  for (const r of input.rows.slice(from)) if (!r.excluded) total += estimateMessageTokens(r.message);
  return total;
}
