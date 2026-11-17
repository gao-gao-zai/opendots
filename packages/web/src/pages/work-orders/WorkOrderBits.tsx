// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的小部件：编号（#12）、来源、待接受、计划进度、截止时间、停滞计数、计划的每一步。
// 任务单列表、抽屉、详情页和 Dot 右栏共用。样子在 styles/agents-workorders.css（.wo-*）。
import { useMemo } from "react";
import type { ReactNode } from "react";
import type { Agent, WorkOrder } from "@opendots/contracts";
import { useDots, useWorkOrders } from "../../api/queries.ts";
import { Icon } from "../../components/icons.tsx";
import { Avatar } from "../../components/Status.tsx";
import { Id } from "../../components/ui.tsx";
import { agentStatus, label, planStepStatus, workOrderOrigin, workOrderOriginShort } from "../../i18n/zh.ts";
import { dependencyLabel, planDependencies } from "../../lib/plan.ts";
import { links } from "../../lib/router.ts";
import { statusDotKind, WORK_ORDER_DONE } from "../../lib/status.ts";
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
  const p = planProgress(wo.plan);
  if (p.total === 0) return <span className="muted small">还没有计划</span>;
  return (
    <span className="small" title="做完和跳过的步数 / 总步数">
      计划 {p.done}/{p.total}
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

/** 全部任务单的编号（#12，按创建先后数，见 workOrders.ts 的 workOrderNumbers）。和侧栏、Dot 页共用同一份列表缓存。 */
export function useWorkOrderNumbers(): Map<string, number> {
  const all = useWorkOrders({});
  return useMemo(() => workOrderNumbers(all.data?.items ?? []), [all.data]);
}

/** "#12"：弱化色、等宽数字。列表还没读到时不画。 */
export function WorkOrderNum({ id, className }: { id: string; className?: string }) {
  const n = useWorkOrderNumbers().get(id);
  if (n === undefined) return null;
  return <span className={className ?? "num"}>#{n}</span>;
}

/** 计划进度：一条 64px 的进度条 + "2 / 4"；没有计划时写"还没有计划"。 */
export function PlanBar({ wo }: { wo: WorkOrder }) {
  const p = planProgress(wo.plan);
  if (p.total === 0) return <span className="wo-none">还没有计划</span>;
  return (
    <span className="wo-prog" title="做完和跳过的步数 / 总步数">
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

/** 计划里一步的标记：完成打勾，进行中绿点，等你（负责的 Agent 在等你、受阻）琥珀点，待办空心，跳过灰。 */
function stepKind(status: string, agents: readonly Agent[]): "done" | "run" | "wait" | "todo" | "skip" {
  if (status === "done") return "done";
  if (status === "skipped") return "skip";
  if (status === "blocked") return "wait";
  if (status === "in_progress") return agents.some((a) => statusDotKind(a.status) === "wait") ? "wait" : "run";
  return "todo";
}

/**
 * 计划的每一步（照样稿的 .steps）：标记、标题，下面一行小字是状态、负责的 Agent、依赖。
 * full：详情页上写全依赖（第 N 步「标题」（状态））和备注；抽屉里只写"依赖第 3 步"。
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
  const byId = new Map(agents.map((a) => [a.id, a]));
  return (
    <ol className={full ? "wo-steps" : "wo-steps is-compact"}>
      {wo.plan.map((s) => {
        const mine = s.agentIds.map((id) => byId.get(id)).filter((a): a is Agent => !!a);
        const kind = stepKind(s.status, mine);
        const deps = planDependencies(s, wo.plan);
        const meta: ReactNode[] = [label(planStepStatus, s.status)];
        s.agentIds.forEach((id) => {
          const a = byId.get(id);
          const name = a ? `Agent「${a.title}」` : "Agent";
          meta.push(
            <span key={id}>
              {onOpenAgent ? (
                <button type="button" className="link" onClick={() => onOpenAgent(id)}>
                  {name}
                </button>
              ) : (
                <a href={links.agent(id)}>{name}</a>
              )}
              {full && a && `（${label(agentStatus, a.status)}）`}
            </span>,
          );
        });
        if (deps.length > 0) {
          meta.push(
            full ? (
              <span key="deps">
                依赖
                {deps.map((d, i) => (
                  <span key={d.id}>
                    {i > 0 && "、"}
                    {dependencyLabel(d)}
                    {d.status ? `（${label(planStepStatus, d.status)}）` : "（不在计划里）"}
                  </span>
                ))}
              </span>
            ) : (
              <span key="deps">依赖{deps.map((d) => (d.index === null ? `「${d.title}」` : `第 ${d.index} 步`)).join("、")}</span>
            ),
          );
        }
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

const hmFmt = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * 这两页的时间写法（样稿 README）："今天 09:58""昨天 21:10""11月16日 22:07"（不是今年的带上年份）。
 * 共用的 formatTime 今天的写"09:58:00"，以后统一时可以换成这个。
 */
export function dayTime(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  const t = hmFmt.format(d);
  if (diff === 0) return `今天 ${t}`;
  if (diff === 1) return `昨天 ${t}`;
  if (diff === -1) return `明天 ${t}`;
  return `${d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 ${t}`;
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
