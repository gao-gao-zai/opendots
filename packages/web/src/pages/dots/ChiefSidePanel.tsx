// SPDX-License-Identifier: GPL-3.0-or-later
// 总 Dot 的详情（对话页右边抽屉里，DotHeader 下面，m2-spec 8.2）：它下发的任务单（按状态分组）、各专业 Dot、信息搜集任务。
// 总 Dot 不派 Agent、不合并（D-104），所以没有 Agent 和合并记录两块。
// 里程碑 3（m3-spec 9.2）：每个专业 Dot 加"记忆 N 条"，链接到记忆页。
import { useDots, useInfoTasks, useMemories, useWorkOrders } from "../../api/queries.ts";
import { DrawerSection } from "../../components/Drawer.tsx";
import { Row, Rows } from "../../components/Layout.tsx";
import { Avatar, StatusDot, Tag } from "../../components/Status.tsx";
import { Empty, ErrorBox } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE, isOldToolset } from "../../lib/status.ts";
import { dotPauseReason, dotStatus, label } from "../../i18n/zh.ts";
import { DEFAULT_CLOSED_WITHIN, boardColumns, filterWorkOrders } from "../work-orders/workOrders.ts";
import { InfoRow, WorkOrderRow } from "./drawer/rows.tsx";
import { useWorkOrderIndex } from "./drawer/workOrderIndex.ts";

/** 一个专业 Dot 的记忆条数（live 的），链到记忆页。 */
function MemoryCount({ dotId }: { dotId: string }) {
  const memories = useMemories(dotId);
  const n = memories.data?.items.length;
  return (
    <a className="link" href={links.memoryOf(dotId)}>
      记忆 {n ?? "…"} 条
    </a>
  );
}

export function ChiefSidePanel({ dotId }: { dotId: string }) {
  const issued = useWorkOrders({ issuerDotId: dotId });
  const dots = useDots();
  const infos = useInfoTasks({ dotId });
  const idx = useWorkOrderIndex();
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
      <DrawerSection
        title="下发的任务单"
        count={list.filter((w) => !WORK_ORDER_DONE.includes(w.status)).length || null}
        more={<a className="link" href={links.workOrders({ issuerDotId: dotId })}>看板</a>}
      >
        <ErrorBox error={issued.error} />
        {list.length === 0 && !issued.isPending && <Empty>还没有下发任务单</Empty>}
        {columns.map(({ column, items }) =>
          items.length === 0 ? null : (
            <div key={column.key} className="cv-group">
              <div className="cv-group-title">
                {column.title}（{items.length}）{column.key === "done" ? " · 最近 7 天" : ""}
              </div>
              <Rows>
                {items.map((w) => (
                  <WorkOrderRow key={w.id} wo={w} idx={idx} showDot />
                ))}
              </Rows>
            </div>
          ),
        )}
      </DrawerSection>
      <DrawerSection title="专业 Dot" count={specialists.length || null} more={<a className="link" href={links.hierarchy()}>层级图</a>}>
        <ErrorBox error={dots.error} />
        {specialists.length ? (
          <Rows>
            {specialists.map((d) => {
              const open = openBy.get(d.id) ?? 0;
              return (
                <Row
                  key={d.id}
                  lead={<Avatar name={d.name} />}
                  title={
                    <a className="cv-plain" href={links.dot(d.id)}>
                      {d.name}
                    </a>
                  }
                  sub={
                    <>
                      {open > 0 && <>在办 {open} 张 · </>}
                      {d.status === "paused" && d.pauseReason && <>{label(dotPauseReason, d.pauseReason)} · </>}
                      <MemoryCount dotId={d.id} />
                    </>
                  }
                  trailing={
                    isOldToolset(d.toolsetVersion) ? (
                      <Tag tone="warn" title="新开会话之前，总 Dot 不能给它下单、发消息">
                        旧会话
                      </Tag>
                    ) : undefined
                  }
                  status={<StatusDot status={d.status} label={label(dotStatus, d.status)} />}
                />
              );
            })}
          </Rows>
        ) : (
          <Empty>还没有专业 Dot。总 Dot 可以建议新建，你在收件箱里决定</Empty>
        )}
      </DrawerSection>
      <DrawerSection title="信息搜集" more={<a className="link" href={links.infoTasks({ dotId })}>全部</a>}>
        <ErrorBox error={infos.error} />
        {infoList.length ? (
          <Rows>
            {infoList.map((t) => (
              <InfoRow key={t.id} t={t} />
            ))}
          </Rows>
        ) : (
          <Empty>没有信息搜集任务</Empty>
        )}
      </DrawerSection>
    </>
  );
}
