// SPDX-License-Identifier: GPL-3.0-or-later
// 花费的读接口（m5-spec 6.1、6.4、6.8、11.1）：GET /dots/:id/costs（今天、本月的花费和上限，按来源和"自己 / 信息搜集 / Agent"拆分）、
// GET /costs（?from&to&groupBy=dot|day|source）。响应的形状在服务端（server/src/http/costs.ts，加上 core/cost.ts 的 CapLine），
// contracts 里没有，这里照抄一份（交回报告"contracts 缺的"）。
// 花费没有自己的事件：Dot 轮次、Agent 轮次、信息搜集、Dot（上限、放行）、设置变了时重拉（cacheUpdates.ts），另外开着时每分钟重拉一次。
import { useQuery } from "@tanstack/react-query";
import type { CostSource, DotBudget, DotPauseReason, DotStatus } from "@opendots/contracts";
import type { ApiClient } from "./client.ts";
import { qk } from "./keys.ts";
import { useServices } from "./services.ts";

/** 一种来源的花费，按"它自己 / 信息搜集 / Agent"拆开。label 是服务端写好的说法（m5-spec 6.1 的表）。 */
export interface SourceCostRow {
  source: CostSource;
  label: string;
  self: number;
  info: number;
  agents: number;
  review?: number;
  totalUsd: number;
}

/** 不计量的用量（订阅额度、登录方式不明，审查 SPEND-1）：花费是 0，只写轮数和 token。服务端（core 的 unmeteredUsage）算好的，只列有轮次的。 */
export interface UnmeteredUsageRow {
  source: "unmetered" | "unknown_auth";
  label: string;
  selfTurns: number;
  agentTurns: number;
  inputTokens: number;
  outputTokens: number;
}

/** 一个周期（今天、本月）的花费。 */
export interface PeriodCost {
  /** "2026-11-19"（日）或 "2026-11"（月）。 */
  period: string;
  from: string;
  to: string;
  self: number;
  info: number;
  agents: number;
  /** 自动审核独立计费；旧服务端没有。 */
  review?: number;
  totalUsd: number;
  /** 只列有花费的来源。 */
  bySource: SourceCostRow[];
  /** 不计量的用量（老的服务端没有这一项）。 */
  unmeteredUsage?: UnmeteredUsageRow[];
  /** 单价未知（记了用量、没算出钱）的 Agent 轮次（m5-spec 6.8）。 */
  unpricedAgentTurns: number;
  unpricedReviews?: number;
}

/** 一种上限的现状（core 的 CapLine）：只列设了的。 */
export interface CapLine {
  scope: "dot" | "total";
  periodKind: "daily" | "monthly";
  period: string;
  limitUsd: number | null;
  spentUsd: number;
  /** 这个周期放行了，不按它挡。 */
  overridden: boolean;
  /** 到了上限而且没有放行。 */
  reached: boolean;
  /** 到了提醒线（warnPercent）。 */
  warned: boolean;
}

/** GET /dots/:id/costs 的响应。 */
export interface DotCosts {
  dotId: string;
  /** 有没有计量：订阅、登录方式不明的外部大脑为 false，上限对它自己的对话不生效。 */
  metered: boolean;
  status: DotStatus;
  pauseReason: DotPauseReason | null;
  pausedPeriod: string | null;
  capOverride: { daily?: string; monthly?: string };
  budget: DotBudget;
  today: PeriodCost;
  month: PeriodCost;
  caps: CapLine[];
  /** 外部大脑的账号额度：对方最近一次报的已用百分比（API 大脑、还没报过为 null；老的服务端没有这一项）。 */
  quota?: { usedPercent: number | null; resetsAt: string | null; at: string } | null;
  warnPercent: number;
  autoResume: boolean;
  timeZoneNote: string;
  notes: { unknownPrice: string; unmetered: string; workOrderBudget: string };
}

export interface CostsByDotItem {
  dotId: string | null;
  name: string | null;
  self: number;
  info: number;
  agents: number;
  review?: number;
  totalUsd: number;
}

/** GET /costs?groupBy=dot 的响应（只用到这一种）。 */
export interface CostsByDot {
  from: string;
  to: string;
  groupBy: "dot";
  totalUsd: number;
  unpricedAgentTurns: number;
  unpricedReviews?: number;
  items: CostsByDotItem[];
}

export interface CostsQuery {
  /** YYYY-MM-DD（平台本地的那一天）或 ISO 时间；不给是本月。 */
  from?: string;
  to?: string;
}

export const costCalls = {
  dot: (api: ApiClient, dotId: string) => api.get<DotCosts>(`/dots/${encodeURIComponent(dotId)}/costs`),
  byDot: (api: ApiClient, q: CostsQuery) => api.get<CostsByDot>("/costs", { ...q, groupBy: "dot" }),
};

/** enabled 为 false（或没有 dotId）时不查，只读缓存里有的。 */
export function useDotCosts(dotId: string | null, opts: { enabled?: boolean } = {}) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.dotCosts(dotId ?? ""),
    queryFn: () => costCalls.dot(api, dotId!),
    enabled: !!dotId && opts.enabled !== false,
    refetchInterval: 60_000,
  });
}

export function useCostsByDot(q: CostsQuery) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.costs({ ...q, groupBy: "dot" }), queryFn: () => costCalls.byDot(api, q), refetchInterval: 60_000 });
}
