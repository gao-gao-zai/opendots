// SPDX-License-Identifier: GPL-3.0-or-later
// 总 Dot 的详情（对话页右边抽屉里，DotHeader 下面，m2-spec 8.2）：它下发的任务单（按状态分组）、各专业 Dot、信息搜集任务。
// 总 Dot 不派 Agent、不合并（D-104），所以没有 Agent 和合并记录两块。
// 里程碑 3（m3-spec 9.2）：每个专业 Dot 加"记忆 N 条"，链接到记忆页。
import { useDots, useInfoTasks, useMemories } from "../../api/queries.ts";
import { DotStateBadge } from "../../components/DotState.tsx";
import { DrawerSection } from "../../components/Drawer.tsx";
import { Row, Rows } from "../../components/Layout.tsx";
import { Avatar, Tag } from "../../components/Status.tsx";
import { Empty, ErrorBox } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { isOldToolset } from "../../lib/status.ts";
import { dotPauseReason, label } from "../../i18n/zh.ts";
import { InfoRow } from "./drawer/rows.tsx";
import { PanelOrderRows, usePanelOrderPage } from "./PanelOrders.tsx";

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
  const issued = usePanelOrderPage({ issuerDotId: dotId });
  const dots = useDots();
  const infos = useInfoTasks({ dotId });
  const specialists = (dots.data?.items ?? []).filter((d) => d.role !== "chief");
  const counts = issued.page.data?.counts;
  const openBy = issued.page.data?.openByDot;
  const infoList = [...(infos.data?.items ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
  return (
    <>
      <DrawerSection
        title="下发的任务单"
        count={counts ? counts.all - counts.done || null : null}
        more={<a className="link" href={links.workOrders({ issuerDotId: dotId })}>看板</a>}
      >
        <PanelOrderRows view={issued} grouped showDot />
      </DrawerSection>
      <DrawerSection title="专业 Dot" count={specialists.length || null} more={<a className="link" href={links.hierarchy()}>层级图</a>}>
        <ErrorBox error={dots.error} />
        {specialists.length ? (
          <Rows>
            {specialists.map((d) => {
              const open = openBy?.[d.id] ?? 0;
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
                  status={<DotStateBadge dot={d} />}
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
