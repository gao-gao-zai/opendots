// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的小标签：来源（你 / 总 Dot）、待接受、计划进度、截止时间、停滞计数。看板、详情和 Dot 右栏共用。
import type { WorkOrder } from "@opendots/contracts";
import { Time } from "../../components/ui.tsx";
import { workOrderOrigin, workOrderOriginShort } from "../../i18n/zh.ts";
import { deadlineState, planProgress, stallText } from "./workOrders.ts";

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

export function DeadlineTag({ wo, now }: { wo: WorkOrder; now?: Date }) {
  if (!wo.deadline) return null;
  const s = deadlineState(wo, now ?? new Date());
  const cls = s === "overdue" ? "tag danger" : s === "soon" ? "tag warn" : "tag";
  return (
    <span className={cls}>
      {s === "overdue" ? "已过截止 " : "截止 "}
      <Time iso={wo.deadline} />
    </span>
  );
}

export function StallTag({ wo }: { wo: WorkOrder }) {
  const text = stallText(wo);
  if (!text) return null;
  return (
    <span className={`tag${wo.stall.level >= 1 ? " warn" : ""}`} title={text}>
      停滞 {wo.stall.count}
    </span>
  );
}

/** 一行标签：来源、待接受、截止、停滞。 */
export function WorkOrderTags({ wo }: { wo: WorkOrder }) {
  return (
    <>
      <OriginTag wo={wo} />
      {wo.status === "submitted" && <span className="tag warn">待接受</span>}
      <DeadlineTag wo={wo} />
      <StallTag wo={wo} />
    </>
  );
}
