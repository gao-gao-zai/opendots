// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一行行（设计稿 dot.html 的抽屉）：任务单、Agent、信息搜集、合并记录。
// 任务单和 Agent 的行是普通链接：在对话页的抽屉里点了，外层拦下来在抽屉里点进去一层（entityLinks.ts），
// 中键、Ctrl+点击照旧在新标签页打开详情页。
import type { ReactNode } from "react";
import type { Agent, InfoTask, Merge, WorkOrder } from "@opendots/contracts";
import { Row } from "../../../components/Layout.tsx";
import { DotName } from "../../../components/links.tsx";
import { StatusDot } from "../../../components/Status.tsx";
import { infoMode, infoTaskStatus, label, mergeStatus, preset, queuedReason, workOrderStatus } from "../../../i18n/zh.ts";
import { links } from "../../../lib/router.ts";
import { AgentStatusDot } from "../../agents/AgentBits.tsx";
import { formatCost, formatDuration, infoDurationMs } from "../../info/info.ts";
import { deadlineState, planProgress, stallText } from "../../work-orders/workOrders.ts";
import { friendlyTime } from "../time.ts";
import { numLabel } from "./workOrderIndex.ts";
import type { WorkOrderIndex } from "./workOrderIndex.ts";

/** "计划 2 / 4 · 截止 11月20日 18:00 · 总 Dot 下发 · 停滞 2"。 */
export function workOrderSub(wo: WorkOrder, showDot = false): ReactNode {
  const p = planProgress(wo.plan);
  const ds = deadlineState(wo, new Date());
  const stall = stallText(wo);
  const parts: ReactNode[] = [
    showDot && <DotName key="dot" dotId={wo.dotId} />,
    p.total ? `计划 ${p.done} / ${p.total}` : "还没有计划",
    wo.deadline && `${ds === "overdue" ? "已过截止 " : "截止 "}${friendlyTime(wo.deadline)}`,
    !showDot && wo.origin === "dot" && "总 Dot 下发",
    stall && <span key="stall" title={stall}>停滞 {wo.stall.count}</span>,
  ].filter(Boolean);
  return parts.map((x, i) => (
    <span key={i}>
      {i > 0 && " · "}
      {x}
    </span>
  ));
}

export function WorkOrderRow({ wo, idx, showDot, compact }: { wo: WorkOrder; idx: WorkOrderIndex; showDot?: boolean; compact?: boolean }) {
  return (
    <Row
      href={links.workOrder(wo.id)}
      icon="clipboard"
      num={numLabel(idx.numberOf(wo.id)) || undefined}
      title={wo.title}
      sub={compact ? undefined : workOrderSub(wo, showDot)}
      status={<StatusDot status={wo.status} label={label(workOrderStatus, wo.status)} />}
      chevron
      compact={compact}
      titleAttr={wo.title}
    />
  );
}

export function AgentRow({ a, compact }: { a: Agent; compact?: boolean }) {
  const sub = [
    label(preset, a.preset),
    a.network ? "联网" : null,
    a.status === "queued" && a.queuedReason ? label(queuedReason, a.queuedReason) : null,
    a.lastActivityAt ? friendlyTime(a.lastActivityAt) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Row
      href={links.agent(a.id)}
      icon="bot"
      title={a.title}
      sub={compact ? undefined : sub}
      time={compact ? friendlyTime(a.lastActivityAt ?? a.updatedAt) : undefined}
      status={<AgentStatusDot a={a} />}
      chevron
      compact={compact}
      titleAttr={a.title}
    />
  );
}

function head(q: string, n = 60): string {
  const one = q.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

export function InfoRow({ t }: { t: InfoTask }) {
  return (
    <Row
      href={links.infoTask(t.id)}
      icon="search"
      title={head(t.question)}
      sub={[label(infoMode, t.mode), formatDuration(infoDurationMs(t, new Date())), formatCost(t.usage?.costUsd), friendlyTime(t.createdAt)].join(" · ")}
      status={<StatusDot status={t.status} label={label(infoTaskStatus, t.status)} />}
      chevron
      titleAttr={t.question}
    />
  );
}

export function MergeRow({ m }: { m: Merge }) {
  return (
    <div className="cv-merge">
      <Row
        icon="check"
        title={
          <>
            <code>{m.sourceBranch}</code> → <code>{m.targetBranch}</code>
          </>
        }
        sub={[m.conflictFiles.length > 0 ? `${m.conflictFiles.length} 个文件冲突` : null, friendlyTime(m.updatedAt)].filter(Boolean).join(" · ")}
        status={<StatusDot status={m.status} label={label(mergeStatus, m.status)} />}
      />
      {m.message && <p className="cv-merge-msg">{m.message}</p>}
    </div>
  );
}
