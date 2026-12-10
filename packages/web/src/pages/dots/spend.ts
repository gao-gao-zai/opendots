// SPDX-License-Identifier: GPL-3.0-or-later
// 花费卡（m5-spec 6.1、6.4～6.6、6.8、11.2）的文字和判断：上限那一行写什么、进度、"今天放行"和"本月放行"什么时候给、
// 花费来源的说法。只照服务端算好的数（GET /dots/:id/costs）显示，不自己求和（不变量 17）。估算不说成账单。
import type { AgentSpend, AgentTurnStatus, CostSource, DotPauseReason } from "@opendots/contracts";
import type { CapLine, DotCosts, UnmeteredUsageRow } from "../../api/costs.ts";
import { formatTokens } from "../../lib/format.ts";
import { formatCost } from "../info/info.ts";

/** 每种来源的短名（花费卡的来源一行；说法全文是服务端给的 label）。 */
export const COST_SOURCE_SHORT: Record<CostSource, string> = {
  measured: "平台计算",
  proxy_estimate: "代理估算",
  token_estimate: "按 token 估算",
  agent_reported: "智能体自报",
  unmetered: "订阅额度",
  unknown_auth: "登录方式不明",
};

/** 每种来源写给你看的话（m5-spec 6.1 的表），和服务端 COST_SOURCE_LABEL 一致；服务端给了 label 时用服务端的。 */
export const COST_SOURCE_LABEL: Record<CostSource, string> = {
  measured: "平台按回应里的用量和单价计算，可能和服务商账单有出入",
  proxy_estimate: "平台按代理读到的用量估算",
  token_estimate: "平台按智能体上报的 token 估算",
  agent_reported: "智能体自己估算，一轮结束才知道",
  unmetered: "走订阅额度，不计入花费",
  unknown_auth: "登录方式不明，花费没有计入",
};

/** 上限那一行的名字："这个 Dot · 每天"、"平台总的 · 每月"。 */
export function capLineTitle(l: Pick<CapLine, "scope" | "periodKind">): string {
  return `${l.scope === "dot" ? "这个 Dot" : "平台总的"} · ${l.periodKind === "daily" ? "每天" : "每月"}`;
}

/** 到了上限、到了提醒线、已放行。 */
export function capLineState(l: Pick<CapLine, "periodKind" | "overridden" | "reached" | "warned">, warnPercent: number): { text: string; tone: "danger" | "warn" } | null {
  if (l.overridden) return { text: l.periodKind === "daily" ? "今天已放行" : "本月已放行", tone: "warn" };
  if (l.reached) return { text: "到了上限", tone: "danger" };
  if (l.warned) return { text: `到了 ${warnPercent}%`, tone: "warn" };
  return null;
}

/** 进度：花了上限的百分之几（最多 100）。上限是 0 或没有时为 null。 */
export function capPercent(l: Pick<CapLine, "spentUsd" | "limitUsd">): number | null {
  if (!l.limitUsd || l.limitUsd <= 0) return null;
  return Math.min(100, Math.round((l.spentUsd / l.limitUsd) * 100));
}

/** "$1.23 / $5.00"。 */
export function capLineValue(l: Pick<CapLine, "spentUsd" | "limitUsd">): string {
  return `${formatCost(l.spentUsd)} / ${l.limitUsd === null ? "不限" : formatCost(l.limitUsd)}`;
}

const COST_PAUSE: readonly DotPauseReason[] = ["daily_cost", "monthly_cost", "total_cost"];

/** 因花费上限暂停的（m5-spec 6.5）。 */
export function isCostPause(reason: DotPauseReason | null | undefined): boolean {
  return !!reason && COST_PAUSE.includes(reason);
}

/**
 * 因花费上限暂停时该放行哪一种（m5-spec 6.6）：daily_cost 今天、monthly_cost 本月；total_cost 看记下的周期
 * （"2026-11-19"是日、"2026-11"是月），读不出来按今天。不是因花费暂停的为 null。
 */
export function overCapForPause(reason: DotPauseReason | null | undefined, pausedPeriod: string | null | undefined): "daily" | "monthly" | null {
  if (reason === "daily_cost") return "daily";
  if (reason === "monthly_cost") return "monthly";
  if (reason === "total_cost") return pausedPeriod && /^\d{4}-\d{2}$/.test(pausedPeriod) ? "monthly" : "daily";
  return null;
}

export interface OverCapButton {
  kind: "daily" | "monthly";
  label: string;
  /** 已经放行了（这个周期不再按这种上限挡）：按钮换成一句"今天已放行"。 */
  done: boolean;
  /** 现在就挡着（到了上限、或者因这种上限暂停着）：主按钮。 */
  urgent: boolean;
}

/**
 * "今天放行"、"本月放行"（m5-spec 6.6）：设了这种上限（Dot 的或平台总的）才给。到了上限、或者因它暂停着的是主按钮；
 * 这个周期已经放行的写"已放行"。还没到上限也能先放行（服务端照收）。
 */
export function overCapButtons(c: Pick<DotCosts, "caps" | "capOverride" | "today" | "month" | "status" | "pauseReason" | "pausedPeriod">): OverCapButton[] {
  const paused = c.status === "paused" ? overCapForPause(c.pauseReason, c.pausedPeriod) : null;
  const out: OverCapButton[] = [];
  for (const kind of ["daily", "monthly"] as const) {
    const lines = c.caps.filter((l) => l.periodKind === kind);
    if (!lines.length && paused !== kind) continue;
    const period = kind === "daily" ? c.today.period : c.month.period;
    out.push({
      kind,
      label: kind === "daily" ? "今天放行" : "本月放行",
      done: c.capOverride[kind] === period,
      urgent: paused === kind || lines.some((l) => l.reached),
    });
  }
  return out;
}

/** "自己 $1.20 · 信息搜集 $0.03 · Agent $0.40"。 */
export function partsText(p: { self: number; info: number; agents: number; review?: number }): string {
  return `自己 ${formatCost(p.self)} · 信息搜集 ${formatCost(p.info)} · Agent ${formatCost(p.agents)}${p.review === undefined ? "" : ` · 自动审核 ${formatCost(p.review)}`}`;
}

/**
 * 不计量的用量一行（审查 SPEND-1）："订阅额度：12k token（3 轮，Dot 自己 2 轮、Agent 1 轮），不计入花费"；
 * 登录方式不明的另说"上限管不到"。数是服务端算好的（不变量 17），这里只拼字。
 */
export function unmeteredUsageText(r: Pick<UnmeteredUsageRow, "source" | "selfTurns" | "agentTurns" | "inputTokens" | "outputTokens">): string {
  const turns = r.selfTurns + r.agentTurns;
  const who = [r.selfTurns ? `Dot 自己 ${r.selfTurns} 轮` : null, r.agentTurns ? `Agent ${r.agentTurns} 轮` : null].filter(Boolean).join("、");
  const tokens = `输入 ${formatTokens(r.inputTokens)}、输出 ${formatTokens(r.outputTokens)} token`;
  return r.source === "unmetered"
    ? `${tokens}（${turns} 轮：${who}），走订阅额度，不计入花费`
    : `${tokens}（${turns} 轮：${who}），登录方式不明，花费没有计入，上限管不到`;
}

/** 账号额度（对方报的已用百分比，m5-spec 1.2、2.15）："额度已用 42%（11月20日 08:00 重置）"。没报百分比为 null。 */
export function quotaText(q: { usedPercent: number | null; resetsAt: string | null } | null | undefined, when: (iso: string) => string): string | null {
  if (!q || q.usedPercent === null) return null;
  return `额度已用 ${Math.round(q.usedPercent)}%${q.resetsAt ? `（${when(q.resetsAt)} 重置）` : ""}`;
}

/** 单价未知的 Agent 轮次（m5-spec 6.8）。 */
export function unpricedText(n: number, period: "today" | "month"): string | null {
  if (n <= 0) return null;
  return `${period === "today" ? "今天" : "本月"}有 ${n} 轮 Agent 单价未知，没有算进上面的数，也不计入上限（到条目里填单价）`;
}

/**
 * 一轮 Agent 的花费（AgentTurn.spend，m5-spec 6.2、6.8、6.9）：金额（单价未知、不计量的写明）和来源。
 * 同一轮里有的模型没有单价（unpricedModels）：有单价的照常写金额，后面补一句哪些模型单价未知（它们没算进去）。
 */
export function spendText(s: { costUsd: number | null; source: CostSource; unpricedModels?: readonly string[]; inputTokens?: number; outputTokens?: number }): string {
  // 不计量的直接写这一轮的 token（审查 SPEND-1：只显示它自己上报的用量）
  const tokens = s.inputTokens !== undefined && s.outputTokens !== undefined ? ` · ${formatTokens(s.inputTokens + s.outputTokens)} token` : "";
  if (s.source === "unmetered") return `走订阅额度，不计入花费${tokens}`;
  if (s.source === "unknown_auth") return `登录方式不明，花费没有计入${tokens}`;
  const unpriced = s.unpricedModels?.length ? s.unpricedModels.join("、") : null;
  if (s.costUsd === null) return unpriced ? `单价未知（${unpriced}）` : "单价未知";
  const money = `${formatCost(s.costUsd)}（${COST_SOURCE_SHORT[s.source]}）`;
  return unpriced ? `${money}，另有 ${unpriced} 单价未知、没算进去` : money;
}

/** 悬停看的细节：来源的说法、请求次数和 token、模型、用的哪份单价。 */
export function spendTitle(s: AgentSpend): string {
  const tokens = [
    `输入 ${formatTokens(s.inputTokens)}`,
    s.cacheReadTokens > 0 ? `缓存读 ${formatTokens(s.cacheReadTokens)}` : null,
    s.cacheWriteTokens + s.cacheWrite1hTokens > 0 ? `缓存写 ${formatTokens(s.cacheWriteTokens + s.cacheWrite1hTokens)}` : null,
    `输出 ${formatTokens(s.outputTokens)}`,
  ]
    .filter(Boolean)
    .join("，");
  return [
    COST_SOURCE_LABEL[s.source],
    `${s.requests} 次请求：${tokens}`,
    s.model ? `模型：${s.model}` : null,
    s.priceRef ? `单价：${s.priceRef}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

/** 这一轮结束了，记下的花费却不是结束时那一次（进程中断，m5-spec 6.9）：最后几秒的用量可能没记上。在跑的不算。 */
export function spendIncomplete(t: { status: AgentTurnStatus; spend: AgentSpend | null }): boolean {
  return !!t.spend && !t.spend.complete && t.status !== "running";
}

export const SPEND_INCOMPLETE_TEXT = "进程中断，最后几秒的用量可能没记上";
