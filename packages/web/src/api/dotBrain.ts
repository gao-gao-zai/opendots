// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的状态（m5-spec 2.11、2.16、11.1）：GET /dots/:id/brain。
// 路由在 A 块的分支上（server/src/http/dot-brain.ts，A 块已挪进 contracts 的 READ_ROUTES），还没合进 main；响应的形状在服务端（DotBrainResponse，
// 加上 dot/external/runtime.ts 的 ExternalBrainStatus、dot/external/usage.ts 的 UsageLimits），contracts 里没有，这里照抄一份
// （交回报告"contracts 缺的"）。API 大脑的 Dot 这个接口回 404，网页不查。
// 进程在不在、是不是在一轮里没有事件：开着大脑卡片时每 15 秒重拉一次；Dot、会话、条目的事件来了也重拉（cacheUpdates.ts）。
import { useQuery } from "@tanstack/react-query";
import type { CostSource, DotToolCheck, ExternalBrain } from "@opendots/contracts";
import type { ApiClient } from "./client.ts";
import { qk } from "./keys.ts";
import { useServices } from "./services.ts";

/** 一条规则能保证到什么程度（D-147）：platform 平台强制；best_effort 尽力而为；partial 一部分平台强制；not_applicable 不适用。 */
export type BrainGuarantee = "platform" | "best_effort" | "partial" | "not_applicable";

export interface BrainLabel {
  rule: string;
  guarantee: BrainGuarantee;
  text: string;
}

/** 实际上限、触发点、硬线（m5-spec 2.11）。 */
export interface BrainUsageLimits {
  limit: number | null;
  trigger: number;
  hard: number | null;
}

/** GET /dots/:id/brain 的响应（server 的 DotBrainResponse）。 */
export interface DotBrainView {
  dotId: string;
  brain: ExternalBrain;
  process: "stopped" | "starting" | "running";
  sessionId: string | null;
  nativeThreadId: string | null;
  brainGeneration: number | null;
  version: string | null;
  costSource: CostSource | null;
  /** 开线程后的自检（m5-spec 3.4、4.4）；进程没起来时为 null。 */
  selfCheck: { ok: boolean; message: string | null; visibleTools: readonly string[] } | null;
  contextWindow: number | null;
  autoCompactLimit: number | null;
  usage: { tokens: number; quality: "exact" | "estimate"; at: string } | null;
  baseOverheadTokens: number | null;
  /** 正在跑的会话在 D-308 的退路模式上（自带工具只记录、不暂停）。A 块后加的字段，老的响应没有。 */
  readOnlyFallback?: boolean;
  turnActive: boolean;
  /** 最近一次出错（进程意外退出、恢复失败）；退避重起时有值。 */
  lastError: string | null;
  /**
   * 大脑正在自己重试接口错误（Claude 遇到 429、529 时自己重试，最长约 3 分钟，m5-spec 4.11）：第几次、第一次重试的时间。
   * 正常读数来了、这一轮结束后为 null。A 块收尾加的字段，老的响应没有。
   */
  retrying?: { attempt: number; since: string } | null;
  runtime: { id: string; name: string; enabled: boolean; state: string; version: string | null } | null;
  /** Codex 条目的 dotToolCheck 结论（m5-spec 3.3）；Claude 为 null。 */
  dotToolCheck: DotToolCheck | null;
  limits: BrainUsageLimits | null;
  /** 花费来源写给你看的话（m5-spec 2.15 的表）。 */
  costLabel: string | null;
  /**
   * Codex 带进 Dot 上下文、关不掉的用户级说明文件（m5-spec 2.16，D-314）；没有、Claude 为 null。A 块后加的字段，老的响应没有。
   * 标注表里另有一行写明它（labels 照服务端给的显示）。
   */
  userInstructions?: { path: string; file: string } | null;
  labels: BrainLabel[];
}

export const brainCalls = {
  get: (api: ApiClient, dotId: string) => api.get<DotBrainView>(`/dots/${encodeURIComponent(dotId)}/brain`),
};

/** 外部大脑的 Dot 才查（enabled）；在跑（进程起着或一轮在进行）时每 15 秒重拉。 */
export function useDotBrain(dotId: string, enabled: boolean) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.dotBrain(dotId),
    queryFn: () => brainCalls.get(api, dotId),
    enabled,
    retry: false,
    refetchInterval: (q) => (q.state.data && (q.state.data.process !== "stopped" || q.state.data.turnActive) ? 15_000 : false),
  });
}
