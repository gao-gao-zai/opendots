// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单（m2-spec 8.2，#/work-orders）：样稿 work-orders.html。960 宽的列表页：
// 筛选标签按看板的栏分（全部、待接受、进行中、需要补充信息、已结束），右边按办理的 Dot、来源筛选，再加一个按标题搜的框；
// 表格每行是编号、标题、办理的 Dot、状态、计划进度、更新时间。点一行在右侧抽屉里打开那张单（Ctrl/⌘ 点还是链接），
// 抽屉里能点进名下的 Agent 再返回；"在任务单页打开"进 #/work-orders/<id> 的完整详情。
// 已结束的默认只看最近 7 天，表格下面可以换。
import { useEffect, useState } from "react";
import type { MouseEvent } from "react";
import { WORK_ORDER_TERMINAL } from "@opendots/contracts";
import { useDots, useWorkOrderBoard } from "../../api/queries.ts";
import type { WorkOrderBoardRow } from "../../api/workOrderBoard.ts";
import { FilterTabs, SearchBox } from "../../components/Controls.tsx";
import { Drawer, useDrawerStack } from "../../components/Drawer.tsx";
import { EmptyState, ListLayout } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { CLOSED_WITHIN, hrefFor, links, navigate } from "../../lib/router.ts";
import type { ClosedWithin, Route, WorkOrderFilter } from "../../lib/router.ts";
import { label, workOrderOrigin, workOrderStatus } from "../../i18n/zh.ts";
import { AgentPanel } from "../agents/AgentPanel.tsx";
import { DayTime, DotChip } from "./WorkOrderBits.tsx";
import { Button } from "../../components/Button.tsx";
import { ApiRequestError } from "../../api/client.ts";
import { GoalButton } from "./GoalButton.tsx";
import { WorkOrderDetail } from "./WorkOrderDetail.tsx";
import { WorkOrderPanel } from "./WorkOrderPanel.tsx";
import {
  CLOSED_WITHIN_LABEL,
  DEFAULT_CLOSED_WITHIN,
  BOARD_COLUMNS,
  deadlineState,
  originChoice,
  withOriginChoice,
  workOrderQuery,
} from "./workOrders.ts";
import type { BoardTab } from "./workOrders.ts";

type WoRoute = Extract<Route, { page: "workOrders" }>;
type Panel = { kind: "wo"; id: string } | { kind: "agent"; id: string };

function Filters({ filter }: { filter: WorkOrderFilter }) {
  const dots = useDots();
  const all = dots.data?.items ?? [];
  const chiefs = all.filter((d) => d.role === "chief");
  const specialists = all.filter((d) => d.role !== "chief");
  const go = (next: WorkOrderFilter) => navigate(hrefFor({ page: "workOrders", workOrderId: null, filter: next }));
  return (
    <>
      <select className="filter" aria-label="按办理的 Dot 筛选" value={filter.dotId ?? ""} onChange={(e) => go({ ...filter, dotId: e.target.value || undefined })}>
        <option value="">全部 Dot</option>
        {specialists.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      {/* 来源和下单方合成一个：你交代的、总 Dot 下发的、某个总 Dot 下发的 */}
      <select className="filter" aria-label="按来源（下单方）筛选" value={originChoice(filter)} onChange={(e) => go(withOriginChoice(filter, e.target.value))}>
        <option value="">全部来源</option>
        <option value="user">{workOrderOrigin.user}</option>
        <option value="dot">{workOrderOrigin.dot}</option>
        {chiefs.map((d) => (
          <option key={d.id} value={`issuer:${d.id}`}>
            {d.name} 下发的
          </option>
        ))}
      </select>
    </>
  );
}

/** 点一行：普通点击在抽屉里打开；Ctrl、⌘、Shift、中键照链接走（新标签页里打开完整详情）。 */
function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;
}

function TableRow({ wo, num, selected, onOpen }: { wo: WorkOrderBoardRow; num: number | undefined; selected: boolean; onOpen: () => void }) {
  const p = wo.progress;
  const deadline = deadlineState(wo, new Date());
  return (
    <a
      className={`aw-tr aw-tr-body${selected ? " is-selected" : ""}`}
      href={hrefFor({ page: "workOrders", workOrderId: wo.id, filter: {} })}
      aria-current={selected ? "true" : undefined}
      onClick={(e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        onOpen();
      }}
    >
      <span className="aw-td-title">
        <span className="num">{num !== undefined ? `#${num}` : ""}</span>
        <span className="aw-td-main">
          <span className="aw-t-row">
            <span className="t">{wo.managed && <span className="muted">{wo.managed.goalTitle} · </span>}{wo.title}</span>
            {wo.managed?.paused && <span className="tag">已暂停</span>}
            {wo.deadline && <span className="tag" title={deadline === "overdue" ? "已经过了截止时间（到了只提醒一次，不作废）" : undefined}>
              <span><DayTime iso={wo.deadline} />{deadline === "overdue" ? " 截止，已过" : " 截止"}</span></span>}
            {!WORK_ORDER_TERMINAL.includes(wo.status) && wo.stall.count > 0 && <span className="tag"
              title={`连续 ${wo.stall.count} 次巡检没有进展${wo.stall.level >= 2 ? "，重新规划后仍然停滞" : wo.stall.level >= 1 ? "，已提醒 Dot" : ""}`}>停滞 {wo.stall.count}</span>}
          </span>
          <span className="aw-td-sub">
            <DotChipName dotId={wo.dotId} /> · {wo.managed ? `验收 ${p.done} / ${p.total}` : p.total ? `计划 ${p.done} / ${p.total}` : "还没有计划"} · <DayTime iso={wo.updatedAt} />
          </span>
        </span>
      </span>
      <span className="aw-c-owner">
        <DotChip dotId={wo.dotId} link={false} />
      </span>
      <span className="aw-c-status">
        <StatusDot status={wo.status} label={label(workOrderStatus, wo.status)} />
      </span>
      <span className="aw-c-prog">
        {p.total ? <span className="wo-prog" title={wo.managed ? "已通过 / 验收项" : "做完和跳过的步数 / 总步数"}>
          <span className="progress"><span style={{ width: `${Math.round(p.done / p.total * 100)}%` }} /></span>
          <span className="val">{p.done} / {p.total}</span></span> : <span className="wo-none">还没有计划</span>}
      </span>
      <span className="aw-c-time">
        <DayTime iso={wo.updatedAt} />
      </span>
    </a>
  );
}

/** 窄的时候标题下面那一行里的 Dot 名字（不带头像）。 */
function DotChipName({ dotId }: { dotId: string }) {
  const dots = useDots();
  return <>{dots.data?.items.find((d) => d.id === dotId)?.name ?? "—"}</>;
}

function Board({ filter }: { filter: WorkOrderFilter }) {
  const [tab, setTab] = useState<BoardTab>("all");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => { const timer = setTimeout(() => setQuery(search.trim()), 250); return () => clearTimeout(timer); }, [search]);
  const closed = filter.closed ?? DEFAULT_CLOSED_WITHIN;
  const pageFor = JSON.stringify([filter, tab, query]);
  const [paging, setPaging] = useState<{ for: string; cursors: (string | undefined)[] }>({ for: pageFor, cursors: [undefined] });
  const cursors = paging.for === pageFor ? paging.cursors : [undefined];
  const cursor = cursors[cursors.length - 1];
  const wos = useWorkOrderBoard({ ...workOrderQuery(filter), tab, closed, q: query, limit: 40, ...(cursor && { cursor }) });
  const d = useDrawerStack<Panel>();
  const rows = wos.data?.items ?? [];
  const counts = wos.data?.counts;
  const stalePage = wos.error instanceof ApiRequestError && wos.error.code === "conflict";
  const filtered = !!(filter.dotId || filter.issuerDotId || filter.origin);
  const openWo = d.top?.kind === "wo" ? d.top.id : null;
  const goClosed = (c: ClosedWithin) => navigate(hrefFor({ page: "workOrders", workOrderId: null, filter: { ...filter, closed: c } }));

  const drawer = (
    <Drawer open={d.isOpen} onClose={d.close} onBack={d.canBack ? d.back : undefined}>
      {d.top?.kind === "wo" && <WorkOrderPanel key={d.top.id} workOrderId={d.top.id} onOpenAgent={(id) => d.push({ kind: "agent", id })} />}
      {d.top?.kind === "agent" && <AgentPanel key={d.top.id} agentId={d.top.id} onOpenWorkOrder={(id) => d.push({ kind: "wo", id })} />}
    </Drawer>
  );

  return (
    <ListLayout title="任务单" drawer={drawer} actions={<a className="link" href={links.activity(filter.dotId)}>在活动中查看同一结果</a>}>
      <div className="toolbar aw-toolbar">
        <FilterTabs
          label="按状态筛选"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: "all", label: "全部", count: counts?.all ?? 0 },
            ...BOARD_COLUMNS.map(column => ({ value: column.key, label: column.title, count: counts?.[column.key] ?? 0 })),
          ]}
        />
        <span className="push" />
        <GoalButton />
        <Filters filter={filter} />
        <SearchBox className="wo-search" value={search} onChange={setSearch} placeholder="搜索任务单、目标或 #编号" />
      </div>
      {wos.isPending ? (
        <Loading />
      ) : wos.error ? (
        <><ErrorBox error={wos.error} />{stalePage && <Button viewOnly onClick={() => { setPaging({ for: pageFor, cursors: [undefined] });
          if (!cursor) void wos.refetch(); }}>返回第一页重新核对</Button>}</>
      ) : !filtered && !query && tab === "all" && (wos.data?.total ?? 0) === 0 ? (
        <EmptyState icon="clipboard" title="当前时间范围内没有任务单">
          任务单由 Dot 登记：在 Dot 的对话里交代一件事，或者让总 Dot 分派。
          {closed !== "all" && <button type="button" className="link" onClick={() => goClosed("all")}>显示全部历史</button>}
        </EmptyState>
      ) : (
        <>
          <div className="aw-table" role="list" aria-label="任务单">
            <div className="aw-tr aw-tr-head" aria-hidden="true">
              <span>标题</span>
              <span className="aw-c-owner">办理</span>
              <span className="aw-c-status">状态</span>
              <span className="aw-c-prog">计划</span>
              <span className="aw-c-time">更新</span>
            </div>
            {rows.length ? (
              rows.map((w) => (
                <div role="listitem" key={w.id}>
                  <TableRow wo={w} num={w.number} selected={openWo === w.id} onOpen={() => d.open({ kind: "wo", id: w.id })} />
                </div>
              ))
            ) : (
              <p className="aw-table-empty">没有符合条件的任务单</p>
            )}
          </div>
          <p className="aw-list-foot">
            <span>第 {cursors.length} 页 · 共 {wos.data?.total ?? 0} 项 · 每页最多 40 项</span>
            <Button viewOnly disabled={cursors.length <= 1 || wos.isFetching} onClick={() => setPaging({ for: pageFor, cursors: cursors.slice(0, -1) })}>上一页</Button>
            <Button viewOnly disabled={!wos.data?.nextCursor || wos.isFetching} onClick={() => {
              if (wos.data?.nextCursor) setPaging({ for: pageFor, cursors: [...cursors, wos.data.nextCursor] });
            }}>下一页</Button>
            <span>已结束的只显示</span>
            <select className="filter" aria-label="已结束的看多久以内" value={closed} onChange={(e) => goClosed(e.target.value as ClosedWithin)}>
              {CLOSED_WITHIN.map((c) => (
                <option key={c} value={c}>
                  {CLOSED_WITHIN_LABEL[c]}
                </option>
              ))}
            </select>
            {closed !== "all" && (
              <button type="button" className="link" onClick={() => goClosed("all")}>
                显示全部
              </button>
            )}
          </p>
        </>
      )}
    </ListLayout>
  );
}

export function WorkOrdersPage({ route }: { route: WoRoute }) {
  if (!route.workOrderId) return <Board filter={route.filter} />;
  return <WorkOrderDetail key={route.workOrderId} workOrderId={route.workOrderId} filter={route.filter} />;
}
