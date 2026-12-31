// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的小部件：编号（#12）、来源、待接受、计划进度、截止时间、停滞计数、计划的每一步。
// 任务单列表、抽屉、详情页和 Dot 右栏共用。样子在 styles/agents-workorders.css（.wo-*）。
import { useMemo } from "react";
import type { ReactNode } from "react";
import type { Agent, PlanStep, WorkOrder } from "@opendots/contracts";
import { useDots, useRequests, useWorkOrderReferences, useWorkOrderIndexRows } from "../../api/queries.ts";
import { Icon } from "../../components/icons.tsx";
import { Avatar } from "../../components/Status.tsx";
import { Id } from "../../components/ui.tsx";
import { label, planStepStatus, workOrderOrigin, workOrderOriginShort } from "../../i18n/zh.ts";
import { formatTime } from "../../lib/format.ts";
import { dependencyLabel, planDependencies } from "../../lib/plan.ts";
import type { PlanDependency } from "../../lib/plan.ts";
import { links } from "../../lib/router.ts";
import { statusDotKind, WORK_ORDER_DONE } from "../../lib/status.ts";
import { agentStatusView, pendingRequestOf, waitStepText } from "../agents/agentState.ts";
import { daysLeft, deadlineState, planProgress, stallText, workOrderNumbers } from "./workOrders.ts";

export function OriginTag({ wo }: { wo: WorkOrder }) {
  const origin = wo.origin ?? "user";
  return (
    <span className="tag" title={workOrderOrigin[origin]}>
      来源：{workOrderOriginShort[origin]}
    </span>
  );
}

export function PlanProgress({ wo }: { wo: WorkOrder }) {
  const p = wo.managed ? { done: wo.managed.criteria.filter((c) => c.status === "passed" && !c.evidenceClearedAt && !c.evidenceExpiredAt).length, total: wo.managed.criteria.length } : planProgress(wo.plan);
  if (p.total === 0) return <span className="muted small">还没有计划</span>;
  return (
    <span className="small" title={wo.managed ? "已通过 / 验收项" : "做完和跳过的步数 / 总步数"}>
      {wo.managed ? "验收" : "计划"} {p.done}/{p.total}
    </span>
  );
}

/** 截止时间的标签。只用描边的标签（颜色只表达状态），过了截止靠文字说明。
 * 时间和“截止”包在一个 span 里：.tag 是 flex，直接放的话“ 截止”前面的空格会被吃掉，成了“今天 18:00截止”。 */
export function DeadlineTag({ wo, now }: { wo: WorkOrder; now?: Date }) {
  if (!wo.deadline) return null;
  const s = deadlineState(wo, now ?? new Date());
  return (
    <span className="tag" title={s === "overdue" ? "已经过了截止时间（到了只提醒一次，不作废）" : undefined}>
      <span>
        <DayTime iso={wo.deadline} />
        {s === "overdue" ? " 截止，已过" : " 截止"}
      </span>
    </span>
  );
}

export function StallTag({ wo }: { wo: WorkOrder }) {
  const text = stallText(wo);
  if (!text) return null;
  return (
    <span className="tag" title={text}>
      停滞 {wo.stall.count}
    </span>
  );
}

/** 一行标签：来源、待接受、截止、停滞。 */
export function WorkOrderTags({ wo }: { wo: WorkOrder }) {
  return (
    <>
      <OriginTag wo={wo} />
      {wo.status === "submitted" && <span className="tag">待接受</span>}
      <DeadlineTag wo={wo} />
      <StallTag wo={wo} />
    </>
  );
}

/** Dot：头像 + 名字（名字链到 Dot 的对话，正文色，悬停下划线）。没有 Dot 的写 empty（默认"—"）。 */
export function DotChip({ dotId, empty, link = true }: { dotId: string | null | undefined; empty?: ReactNode; link?: boolean }) {
  const dots = useDots();
  if (!dotId) return <>{empty ?? <span className="muted">—</span>}</>;
  const name = dots.data?.items.find((d) => d.id === dotId)?.name;
  return (
    <span className="wo-who">
      <Avatar name={name ?? "?"} />
      {link ? (
        <a className="wo-plain" href={links.dot(dotId)}>
          {name ?? <Id id={dotId} />}
        </a>
      ) : (
        <span className="t">{name ?? <Id id={dotId} />}</span>
      )}
    </span>
  );
}

/** 全部任务单的编号（#12）。与 Dot 引用和工作区名称共用轻量索引缓存。 */
export function useWorkOrderNumbers(): Map<string, number> {
  const all = useWorkOrderIndexRows();
  return useMemo(() => workOrderNumbers(all.data?.items ?? []), [all.data]);
}

/** "#12 标题"：蓝色链接，一行放不下时省略（原单、Agent 和信息搜集挂的单）。读不到标题时写 fallback。 */
export function WorkOrderRefLink({ id, fallback = "任务单" }: { id: string; fallback?: string }) {
  const wo = useWorkOrderReferences([id]);
  const reference = wo.data?.items.find(row => row.id === id);
  const n = reference?.number;
  return (
    <a className="link aw-ellipsis" href={links.workOrder(id)} title={reference?.title}>
      {n !== undefined && `#${n} `}
      {reference?.title ?? fallback}
    </a>
  );
}

/** "#12"：弱化色、等宽数字。列表还没读到时不画。 */
export function WorkOrderNum({ id, className }: { id: string; className?: string }) {
  const n = useWorkOrderReferences([id]).data?.items.find(row => row.id === id)?.number;
  if (n === undefined) return null;
  return <span className={className ?? "num"}>#{n}</span>;
}

/** 计划进度：一条 64px 的进度条 + "2 / 4"；没有计划时写"还没有计划"。 */
export function PlanBar({ wo }: { wo: WorkOrder }) {
  const p = wo.managed ? { done: wo.managed.criteria.filter((c) => c.status === "passed").length, total: wo.managed.criteria.length } : planProgress(wo.plan);
  if (p.total === 0) return <span className="wo-none">还没有计划</span>;
  return (
    <span className="wo-prog" title={wo.managed ? "已通过 / 验收项" : "做完和跳过的步数 / 总步数"}>
      <span className="progress">
        <span style={{ width: `${Math.round((p.done / p.total) * 100)}%` }} />
      </span>
      <span className="val">
        {p.done} / {p.total}
      </span>
    </span>
  );
}

/** 截止时间：时间 + "还有 2 天 / 今天到期 / 已过 1 天"（已结束的单只写时间）。 */
export function DeadlineText({ wo, now }: { wo: WorkOrder; now?: Date }) {
  if (!wo.deadline) return null;
  const d = WORK_ORDER_DONE.includes(wo.status) ? null : daysLeft(wo.deadline, now ?? new Date());
  const rest = d === null ? null : d > 1 ? `还有 ${d} 天` : d >= 0 ? "一天之内到期" : `已过 ${-d} 天`;
  return (
    <>
      <DayTime iso={wo.deadline} />
      {rest && <span className="muted">· {rest}</span>}
    </>
  );
}

/** 计划里一步的标记：完成打勾，进行中绿点，等你（负责的 Agent 在等你、单子等你补充、受阻）琥珀点，待办空心，跳过灰。 */
function stepKind(status: PlanStep["status"], agents: readonly Agent[], waiting: boolean): "done" | "run" | "wait" | "todo" | "skip" {
  if (status === "done") return "done";
  if (status === "skipped") return "skip";
  if (status === "blocked" || waiting) return "wait";
  if (status === "in_progress") return agents.some((a) => statusDotKind(a.status) === "wait") ? "wait" : "run";
  return "todo";
}

/** "依赖第 3 步、第 4 步"；悬停看每一步的标题和状态。 */
function DepsText({ deps }: { deps: readonly PlanDependency[] }) {
  const full = deps.map((d) => `${dependencyLabel(d)}${d.status ? `（${label(planStepStatus, d.status)}）` : "（不在计划里）"}`).join("\n");
  return <span title={full}>依赖{deps.map((d) => (d.index === null ? `「${d.title}」` : `第 ${d.index} 步`)).join("、")}</span>;
}

/**
 * 计划的每一步（照样稿的 .steps）：标记、标题，下面一行小字是状态、负责的 Agent、依赖。
 * 负责的 Agent 有等你处理的请求时，状态写"等你批准一条命令 / 等你回答"，琥珀色；单子等你补充时，进行中的那步写"等你补充"。
 * 依赖只在还没开始（待办、受阻）的步骤上写，写成"依赖第 3 步"，悬停看标题和状态。
 * full：详情页上写出每个 Agent 的状态和备注全文；抽屉里备注最多两行。
 * onOpenAgent：在抽屉里点 Agent 是往里点一层；不给就链到 Agent 页。
 */
export function PlanSteps({
  wo,
  agents,
  full,
  onOpenAgent,
}: {
  wo: WorkOrder;
  agents: readonly Agent[];
  full?: boolean;
  onOpenAgent?: (agentId: string) => void;
}) {
  const pending = useRequests("pending").data?.items ?? [];
  const byId = new Map(agents.map((a) => [a.id, a]));
  return (
    <ol className={full ? "wo-steps" : "wo-steps is-compact"}>
      {wo.plan.map((s) => {
        const mine = s.agentIds.map((id) => byId.get(id)).filter((a): a is Agent => !!a);
        const open = s.status !== "done" && s.status !== "skipped";
        // 这一步在等你：负责的 Agent 有等你处理的请求，或者单子等你补充、这一步正在做
        const req = open ? (s.agentIds.map((id) => pendingRequestOf(id, pending)).find((r) => r !== null) ?? null) : null;
        const needInput = !req && s.status === "in_progress" && wo.status === "input_required";
        const kind = stepKind(s.status, mine, !!req || needInput);
        const deps = s.status === "pending" || s.status === "blocked" ? planDependencies(s, wo.plan) : [];
        const meta: ReactNode[] = [req ? waitStepText(req) : needInput ? "等你补充" : label(planStepStatus, s.status)];
        s.agentIds.forEach((id) => {
          const a = byId.get(id);
          const name = a ? `Agent「${a.title}」` : "Agent";
          // 状态已经写在这一步前面的（等你批准……）不再重复
          const st = full && a && req?.agentId !== id ? agentStatusView(a, pending).label : null;
          meta.push(
            <span key={id}>
              {onOpenAgent ? (
                <button type="button" className="link" onClick={() => onOpenAgent(id)}>
                  {name}
                </button>
              ) : (
                <a href={links.agent(id)}>{name}</a>
              )}
              {st && `（${st}）`}
            </span>,
          );
        });
        if (deps.length > 0) meta.push(<DepsText key="deps" deps={deps} />);
        return (
          <li key={s.id} className={`wo-step is-${kind}`}>
            <span className="wo-step-mark" aria-hidden="true">
              {kind === "done" && <Icon name="check" size="xs" />}
            </span>
            <div className="wo-step-main">
              <div className="wo-step-title">{s.title}</div>
              <div className="wo-step-meta">
                {meta.map((m, i) => (
                  <span key={i}>
                    {i > 0 && " · "}
                    {m}
                  </span>
                ))}
              </div>
              {s.notes && (
                <div className="wo-step-note msg-text" title={full ? undefined : s.notes}>
                  {s.notes}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** 概况卡片（Agent、任务单详情顶上那张）里的一格：小标题 + 值（一行放不下时省略，悬停看全文）。 */
export function SumCell({ k, children, title }: { k: string; children: ReactNode; title?: string }) {
  return (
    <div className="aw-sum-cell" title={title}>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * 这两页的时间写法（样稿 README）："今天 09:58""昨天 21:10""11月16日 22:07"（不是今年的带上年份）。
 * 和别的页面共用 lib/format.ts 的 formatTime（ui.tsx 的 Time 也是它），全站一种写法。
 */
export function dayTime(iso: string, now: Date = new Date()): string {
  return formatTime(iso, now);
}

/** dayTime，悬停看完整时间。 */
export function DayTime({ iso }: { iso: string | null | undefined }) {
  if (!iso) return <span className="muted">—</span>;
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString("zh-CN")}>
      {dayTime(iso)}
    </time>
  );
}
