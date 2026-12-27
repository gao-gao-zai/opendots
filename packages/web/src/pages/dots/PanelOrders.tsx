// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { WorkOrderListFilter } from "../../api/keys.ts";
import { useWorkOrderBoard } from "../../api/queries.ts";
import { ApiRequestError } from "../../api/client.ts";
import type { WorkOrderBoardRow } from "../../api/workOrderBoard.ts";
import { Button } from "../../components/Button.tsx";
import { DotName } from "../../components/links.tsx";
import { Row, Rows } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { Empty, ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { workOrderStatus } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE } from "../../lib/status.ts";
import { BOARD_COLUMNS, deadlineState } from "../work-orders/workOrders.ts";
import { friendlyTime } from "./time.ts";

export function usePanelOrderPage(filter: WorkOrderListFilter, activity = false) {
  const scope = JSON.stringify([filter, activity]);
  const [paging, setPaging] = useState<{ scope: string; cursors: (string | undefined)[] }>({ scope, cursors: [undefined] });
  const cursors = paging.scope === scope ? paging.cursors : [undefined];
  const page = useWorkOrderBoard({ ...filter, tab: "all", closed: activity ? "all" : "7d", q: "", limit: 40,
    sort: activity ? "activity" : "board", ...(cursors.at(-1) && { cursor: cursors.at(-1) }) });
  return { page, cursors,
    previous: () => setPaging({ scope, cursors: cursors.slice(0, -1) }),
    next: () => { if (page.data?.nextCursor) setPaging({ scope, cursors: [...cursors, page.data.nextCursor] }); },
    reset: () => { setPaging({ scope, cursors: [undefined] }); if (cursors.length === 1) void page.refetch(); },
  };
}
function OrderRow({ order, showDot }: { order: WorkOrderBoardRow; showDot?: boolean }) {
  const progress = order.progress;
  const deadline = deadlineState(order, new Date());
  const stall = !WORK_ORDER_DONE.includes(order.status) && order.stall.count > 0;
  const sub = [showDot && <DotName key="dot" dotId={order.dotId} />,
    progress.total ? `${order.managed ? "验收" : "计划"} ${progress.done} / ${progress.total}` : "还没有计划",
    order.deadline && `${deadline === "overdue" ? "已过截止 " : "截止 "}${friendlyTime(order.deadline)}`,
    !showDot && order.origin === "dot" && "总 Dot 下发", stall && `停滞 ${order.stall.count}`].filter(Boolean);
  return <Row href={links.workOrder(order.id)} icon="clipboard" num={order.number ? `#${order.number}` : undefined}
    title={order.title} titleAttr={order.title} chevron
    sub={sub.map((part, index) => <span key={index}>{index > 0 && " · "}{part}</span>)}
    status={<StatusDot status={order.status} label={workOrderStatus[order.status]} />} />;
}
export function PanelOrderRows({ view, grouped = false, showDot = false }: {
  view: ReturnType<typeof usePanelOrderPage>; grouped?: boolean; showDot?: boolean;
}) {
  const { page, cursors } = view;
  const items = page.data?.items ?? [];
  const done = (row: WorkOrderBoardRow) => WORK_ORDER_DONE.includes(row.status);
  const rows = (list: WorkOrderBoardRow[]) => <Rows>{list.map(order => <OrderRow key={order.id} order={order} showDot={showDot} />)}</Rows>;
  const open = items.filter(row => !done(row));
  const closed = items.filter(done);
  const conflict = page.error instanceof ApiRequestError && page.error.code === "conflict";
  return <>
    <ErrorBox error={page.error} />
    {page.isPending && <Loading />}
    {!page.error && !page.isPending && !items.length && <Empty>还没有任务单</Empty>}
    {!page.error && (grouped ? BOARD_COLUMNS.map(column => {
      const group = items.filter(row => column.statuses.includes(row.status));
      return group.length ? <div key={column.key} className="cv-group"><div className="cv-group-title">
        {column.title}（本页 {group.length} / 共 {page.data?.counts[column.key] ?? 0}）{column.key === "done" && " · 最近 7 天"}
      </div>{rows(group)}</div> : null;
    }) : <>{open.length > 0 && rows(open)}{items.length > 0 && !open.length && <p className="cv-hint">没有在办的任务单</p>}
      {closed.length > 0 && <Fold className="cv-more" summary={<span>已结束的（本页 {closed.length} / 共 {page.data?.counts.done ?? 0} 张）</span>}>{rows(closed)}</Fold>}</>)}
    {conflict ? <Button viewOnly onClick={view.reset}>返回第一页重新核对</Button> : (page.data?.total ?? 0) > 40 && <p className="cv-hint">
      第 {cursors.length} 页 · 共 {page.data?.total ?? 0} 项
      <Button size="sm" viewOnly disabled={cursors.length <= 1 || page.isFetching} onClick={view.previous}>上一页</Button>
      <Button size="sm" viewOnly disabled={!page.data?.nextCursor || page.isFetching} onClick={view.next}>下一页</Button>
    </p>}
  </>;
}
