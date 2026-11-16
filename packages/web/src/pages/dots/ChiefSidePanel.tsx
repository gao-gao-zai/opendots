// SPDX-License-Identifier: GPL-3.0-or-later
// 总 Dot 的右栏（m2-spec 8.2）：它下发的任务单（按状态）、各专业 Dot 的状态、信息搜集任务。
// 总 Dot 不派 Agent、不合并（D-104），所以没有 Agent 和合并记录两栏。
// 里程碑 3（m3-spec 9.2）：每个专业 Dot 加"记忆 N 条"，链接到记忆页。
import type { WorkOrder } from "@opendots/contracts";
import { useDots, useInfoTasks, useMemories, useWorkOrders } from "../../api/queries.ts";
import { DotName } from "../../components/links.tsx";
import { Empty, ErrorBox, StatusBadge, Time } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE, isOldToolset } from "../../lib/status.ts";
import { dotPauseReason, dotStatus, label } from "../../i18n/zh.ts";
import { InfoTaskList } from "../info/InfoBits.tsx";
import { PlanProgress, WorkOrderTags } from "../work-orders/WorkOrderBits.tsx";
import { DEFAULT_CLOSED_WITHIN, boardColumns, filterWorkOrders } from "../work-orders/workOrders.ts";

function IssuedRow({ wo }: { wo: WorkOrder }) {
  return (
    <li>
      <a href={links.workOrder(wo.id)}>
        <div className="title">
          <span>{wo.title}</span>
        </div>
        <div className="sub">
          <DotName dotId={wo.dotId} />
          <PlanProgress wo={wo} />
          <WorkOrderTags wo={wo} />
          <span className="spacer" />
          <Time iso={wo.updatedAt} />
        </div>
      </a>
    </li>
  );
}

/** 一个专业 Dot 的记忆条数（live 的），链到记忆页。 */
function MemoryCount({ dotId }: { dotId: string }) {
  const memories = useMemories(dotId);
  const n = memories.data?.items.length;
  return (
    <a href={links.memoryOf(dotId)} className="small" style={{ padding: "0 8px 6px", display: "block" }}>
      记忆 {n ?? "…"} 条
    </a>
  );
}

export function ChiefSidePanel({ dotId }: { dotId: string }) {
  const issued = useWorkOrders({ issuerDotId: dotId });
  const dots = useDots();
  const infos = useInfoTasks({ dotId });
  const list = filterWorkOrders(issued.data?.items ?? [], { issuerDotId: dotId });
  const columns = boardColumns(list, DEFAULT_CLOSED_WITHIN, new Date());
  const specialists = (dots.data?.items ?? []).filter((d) => d.role !== "chief");
  const openBy = new Map<string, number>();
  for (const w of list) {
    if (WORK_ORDER_DONE.includes(w.status)) continue;
    openBy.set(w.dotId, (openBy.get(w.dotId) ?? 0) + 1);
  }
  const infoList = [...(infos.data?.items ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
  return (
    <>
      <h3>
        下发的任务单 <a className="small" href={links.workOrders({ issuerDotId: dotId })} style={{ fontWeight: 400 }}>看板</a>
      </h3>
      <ErrorBox error={issued.error} />
      {list.length === 0 && !issued.isPending && <Empty>还没有下发任务单</Empty>}
      {columns.map(({ column, items }) =>
        items.length === 0 ? null : (
          <div key={column.key} className="section">
            <div className="small muted section-head">
              {column.title}（{items.length}）{column.key === "done" ? " · 最近 7 天" : ""}
            </div>
            <ul className="list card" style={{ padding: 2 }}>
              {items.map((w) => (
                <IssuedRow key={w.id} wo={w} />
              ))}
            </ul>
          </div>
        ),
      )}
      <h3>
        专业 Dot <a className="small" href={links.hierarchy()} style={{ fontWeight: 400 }}>层级图</a>
      </h3>
      <ErrorBox error={dots.error} />
      {specialists.length ? (
        <ul className="list card" style={{ padding: 2 }}>
          {specialists.map((d) => (
            <li key={d.id}>
              <a href={links.dot(d.id)}>
                <div className="title">
                  <span>{d.name}</span>
                </div>
                <div className="sub">
                  <StatusBadge status={d.status} text={label(dotStatus, d.status)} />
                  {d.status === "paused" && d.pauseReason && <span>{label(dotPauseReason, d.pauseReason)}</span>}
                  {isOldToolset(d.toolsetVersion) && (
                    <span className="tag warn" title="新开会话之前，总 Dot 不能给它下单、发消息">
                      旧会话
                    </span>
                  )}
                  {(openBy.get(d.id) ?? 0) > 0 && <span>在办 {openBy.get(d.id)} 张</span>}
                </div>
              </a>
              <MemoryCount dotId={d.id} />
            </li>
          ))}
        </ul>
      ) : (
        <Empty>还没有专业 Dot。总 Dot 可以建议新建，你在收件箱里决定</Empty>
      )}
      <h3>
        信息搜集 <a className="small" href={links.infoTasks({ dotId })} style={{ fontWeight: 400 }}>全部</a>
      </h3>
      <ErrorBox error={infos.error} />
      {infoList.length ? <InfoTaskList tasks={infoList} /> : <Empty>没有信息搜集任务</Empty>}
    </>
  );
}
