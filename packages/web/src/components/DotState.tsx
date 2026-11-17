// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 在导航里的状态（README 第 5 条：绿 = 运行中，琥珀 = 等你，红 = 出错，灰 = 空闲）。
// 侧栏头像上的点、对话页顶栏、层级图、设置里的 Dot 列表、总 Dot 抽屉里的专业 Dot 都从这里拿，同一个 Dot 处处一个颜色。
// 颜色怎么算见 lib/status.ts 的 dotDisplayKind。数据用侧栏本来就在用的查询（Dot 列表、全部 Agent、等你回复的请求），
// 同一份缓存，靠事件流保持新鲜，不另外请求。
import type { DotPauseReason, DotStatus } from "@opendots/contracts";
import { useAgents, useDots, useRequests } from "../api/queries.ts";
import { dotPauseReason, dotStatus, label, t } from "../i18n/zh.ts";
import { dotDisplayKind, statusDotKind } from "../lib/status.ts";
import type { DotKind } from "../lib/status.ts";
import { StatusDot } from "./Status.tsx";

/** 算状态要的 Dot 字段。层级图的 Dot 不带暂停原因（undefined），从 Dot 列表里补。 */
export interface DotLike {
  id: string;
  status: DotStatus;
  pauseReason?: DotPauseReason | null;
}

export interface DotState {
  kind: DotKind;
  /** 13px 的状态文字：运行中 / 等你 / 空闲；Dot 自己出错、暂停、上下文满了时写那个状态。 */
  label: string;
  /** 悬停提示：状态加上为什么（暂停的原因、几件事等你回复、几个 Agent 在跑）。 */
  title: string;
}

/** 返回一个函数：给一个 Dot，算出它在导航里的状态。列表里在外层调一次，每行用返回的函数。 */
export function useDotState(): (dot: DotLike) => DotState {
  const dots = useDots();
  // 和侧栏、Agent 页默认（不带筛选）用同一份缓存
  const agents = useAgents({});
  const requests = useRequests("pending");
  const dotItems = dots.data?.items ?? [];
  const agentItems = agents.data?.items ?? [];
  const reqItems = requests.data?.items ?? [];
  return (dot) => {
    const pauseReason = dot.pauseReason !== undefined ? dot.pauseReason : (dotItems.find((d) => d.id === dot.id)?.pauseReason ?? null);
    const kind = dotDisplayKind({ id: dot.id, status: dot.status, pauseReason }, agentItems, reqItems);
    const waiting = reqItems.filter((r) => r.dotId === dot.id).length;
    const running = agentItems.filter((a) => a.dotId === dot.id && statusDotKind(a.status) === "run").length;
    const own = dot.status === "error" || dot.status === "paused" || dot.status === "context_full";
    const text = own ? label(dotStatus, dot.status) : t.shell.dotState[kind === "wait" ? "wait" : kind === "run" ? "run" : "idle"];
    const parts = [text];
    if (dot.status === "paused" && pauseReason) parts.push(label(dotPauseReason, pauseReason));
    if (waiting > 0) parts.push(t.shell.dotWaiting(waiting));
    if (dot.status === "running") parts.push(t.shell.dotTurnRunning);
    if (running > 0) parts.push(t.shell.dotAgentsRunning(running));
    return { kind, label: text, title: parts.join(" · ") };
  };
}

/** 状态点 + 文字（对话页顶栏、列表行里）。 */
export function DotStateBadge({ dot }: { dot: DotLike }) {
  const s = useDotState()(dot);
  return <StatusDot kind={s.kind} label={s.label} title={s.title} />;
}
