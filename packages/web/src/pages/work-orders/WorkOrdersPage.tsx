// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单看板（m2-spec 8.2，#/work-orders）：按状态分栏——待接受、进行中、需要补充信息、已结束（可按时间筛）。
// 能按办理的 Dot、下单方、来源筛选。卡片：标题、Dot、计划进度、截止时间、停滞计数。点开看详情（#/work-orders/<id>）。
import type { WorkOrder } from "@opendots/contracts";
import { useDots, useWorkOrders } from "../../api/queries.ts";
import { DotName } from "../../components/links.tsx";
import { Empty, ErrorBox, Loading, StatusBadge, Time } from "../../components/ui.tsx";
import { CLOSED_WITHIN, hrefFor, navigate } from "../../lib/router.ts";
import type { ClosedWithin, Route, WorkOrderFilter } from "../../lib/router.ts";
import { label, workOrderOrigin, workOrderStatus } from "../../i18n/zh.ts";
import { PlanProgress, WorkOrderTags } from "./WorkOrderBits.tsx";
import { WorkOrderDetail } from "./WorkOrderDetail.tsx";
import { CLOSED_WITHIN_LABEL, DEFAULT_CLOSED_WITHIN, boardColumns, filterWorkOrders, workOrderQuery } from "./workOrders.ts";

type WoRoute = Extract<Route, { page: "workOrders" }>;

function Filters({ filter, workOrderId }: { filter: WorkOrderFilter; workOrderId: string | null }) {
  const dots = useDots();
  const all = dots.data?.items ?? [];
  const chiefs = all.filter((d) => d.role === "chief");
  const specialists = all.filter((d) => d.role !== "chief");
  const go = (next: WorkOrderFilter) => navigate(hrefFor({ page: "workOrders", workOrderId, filter: next }));
  // 下单方："你"就是来源为你；总 Dot 按 issuerDotId。
  const issuer = filter.issuerDotId ?? (filter.origin === "user" ? "user" : "");
  return (
    <div className="actions-row">
      <select aria-label="按办理的 Dot 筛选" style={{ width: "auto" }} value={filter.dotId ?? ""} onChange={(e) => go({ ...filter, dotId: e.target.value || undefined })}>
        <option value="">全部办理的 Dot</option>
        {specialists.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <select
        aria-label="按下单方筛选"
        style={{ width: "auto" }}
        value={issuer}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "user") go({ ...filter, issuerDotId: undefined, origin: "user" });
          else go({ ...filter, issuerDotId: v || undefined, origin: v ? "dot" : undefined });
        }}
      >
        <option value="">全部下单方</option>
        <option value="user">你</option>
        {chiefs.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <select
        aria-label="按来源筛选"
        style={{ width: "auto" }}
        value={filter.origin ?? ""}
        onChange={(e) => {
          const v = e.target.value as "" | "user" | "dot";
          go({ ...filter, origin: v || undefined, issuerDotId: v === "user" ? undefined : filter.issuerDotId });
        }}
      >
        <option value="">全部来源</option>
        <option value="user">{workOrderOrigin.user}</option>
        <option value="dot">{workOrderOrigin.dot}</option>
      </select>
      <select
        aria-label="已结束的看多久以内"
        style={{ width: "auto" }}
        value={filter.closed ?? DEFAULT_CLOSED_WITHIN}
        onChange={(e) => go({ ...filter, closed: e.target.value as ClosedWithin })}
      >
        {CLOSED_WITHIN.map((c) => (
          <option key={c} value={c}>
            已结束：{CLOSED_WITHIN_LABEL[c]}
          </option>
        ))}
      </select>
    </div>
  );
}

function BoardCard({ wo, filter }: { wo: WorkOrder; filter: WorkOrderFilter }) {
  return (
    <a className="card board-card" href={hrefFor({ page: "workOrders", workOrderId: wo.id, filter })}>
      <div className="card-head">
        <strong style={{ flex: 1, minWidth: 0 }}>{wo.title}</strong>
      </div>
      <div className="card-body small">
        <div className="actions-row">
          <DotName dotId={wo.dotId} />
          <PlanProgress wo={wo} />
        </div>
        <div className="actions-row">
          <WorkOrderTags wo={wo} />
          {wo.status !== "submitted" && wo.status !== "working" && wo.status !== "input_required" && (
            <StatusBadge status={wo.status} text={label(workOrderStatus, wo.status)} />
          )}
        </div>
        <div className="muted">
          更新于 <Time iso={wo.updatedAt} />
        </div>
      </div>
    </a>
  );
}

function useFilteredWorkOrders(filter: WorkOrderFilter) {
  const wos = useWorkOrders(workOrderQuery(filter));
  return { query: wos, items: filterWorkOrders(wos.data?.items ?? [], filter) };
}

function Board({ filter }: { filter: WorkOrderFilter }) {
  const { query, items } = useFilteredWorkOrders(filter);
  const columns = boardColumns(items, filter.closed ?? DEFAULT_CLOSED_WITHIN, new Date());
  return (
    <div className="page">
      <div className="page-head">
        <h1>任务单</h1>
        <span className="spacer" />
        <Filters filter={filter} workOrderId={null} />
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.error ? (
        <ErrorBox error={query.error} />
      ) : (
        <div className="board">
          {columns.map(({ column, items: list }) => (
            <section key={column.key} className="board-col">
              <div className="col-head">
                <h2>{column.title}</h2>
                <span className="count">{list.length}</span>
              </div>
              {list.length ? list.map((w) => <BoardCard key={w.id} wo={w} filter={filter} />) : <Empty />}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

/** 详情页左边的简表：同样的筛选，没结束的在前。 */
function SideList({ filter, selectedId }: { filter: WorkOrderFilter; selectedId: string }) {
  const { query, items } = useFilteredWorkOrders(filter);
  const columns = boardColumns(items, filter.closed ?? DEFAULT_CLOSED_WITHIN, new Date());
  return (
    <aside className="column side" style={{ padding: 0 }}>
      <div className="column-head">
        <h2>任务单</h2>
        <span className="spacer" />
        <a href={hrefFor({ page: "workOrders", workOrderId: null, filter })}>看板</a>
      </div>
      <ErrorBox error={query.error} />
      <ul className="list">
        {columns.flatMap(({ column, items: list }) =>
          list.map((w) => (
            <li key={w.id}>
              <a href={hrefFor({ page: "workOrders", workOrderId: w.id, filter })} className={w.id === selectedId ? "active" : undefined}>
                <div className="title">
                  <span>{w.title}</span>
                </div>
                <div className="sub">
                  <StatusBadge status={w.status} text={column.key === "done" ? label(workOrderStatus, w.status) : column.title} />
                  <DotName dotId={w.dotId} />
                </div>
              </a>
            </li>
          )),
        )}
      </ul>
    </aside>
  );
}

export function WorkOrdersPage({ route }: { route: WoRoute }) {
  if (!route.workOrderId) return <Board filter={route.filter} />;
  return (
    <div className="split agents">
      <SideList filter={route.filter} selectedId={route.workOrderId} />
      <WorkOrderDetail key={route.workOrderId} workOrderId={route.workOrderId} />
    </div>
  );
}
