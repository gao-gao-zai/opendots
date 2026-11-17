// SPDX-License-Identifier: GPL-3.0-or-later
// 专业 Dot 的详情（对话页右边抽屉里，DotHeader 下面）：任务单、Agent、未挂任务单的 Agent、Dot 消息、
// 信息搜集、合并记录（m1-spec 8、m2-spec 8.2）。任务单和 Agent 点了在抽屉里点进去一层（WorkOrderPanel、AgentPanel），
// 计划、取消任务单这些在那一层里。总 Dot 的另见 ChiefSidePanel.tsx。
import type { Agent } from "@opendots/contracts";
import { useAgents, useDotMails, useInfoTasks, useMerges, useWorkOrders } from "../../api/queries.ts";
import { DotMailCard } from "../../components/DotMailCard.tsx";
import { DrawerSection } from "../../components/Drawer.tsx";
import { Rows } from "../../components/Layout.tsx";
import { Empty, ErrorBox, Fold } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE, isUntrackedAgent } from "../../lib/status.ts";
import { AgentRow, InfoRow, MergeRow, WorkOrderRow } from "./drawer/rows.tsx";
import { useWorkOrderIndex } from "./drawer/workOrderIndex.ts";

const ACTIVE_FIRST = (a: { status: string; updatedAt: string }, b: { status: string; updatedAt: string }, done: (s: string) => boolean) =>
  Number(done(a.status)) - Number(done(b.status)) || b.updatedAt.localeCompare(a.updatedAt);

function AgentRows({ agents }: { agents: Agent[] }) {
  return (
    <Rows>
      {agents.map((a) => (
        <AgentRow key={a.id} a={a} />
      ))}
    </Rows>
  );
}

export function DotSidePanel({ dotId }: { dotId: string }) {
  const wos = useWorkOrders({ dotId });
  const agents = useAgents({ dotId });
  const merges = useMerges();
  const mails = useDotMails({ dotId });
  const infos = useInfoTasks({ dotId });
  const idx = useWorkOrderIndex();
  const agentList = agents.data?.items ?? [];
  const isDone = (s: string) => (WORK_ORDER_DONE as readonly string[]).includes(s);
  const sortedWos = [...(wos.data?.items ?? [])].sort((a, b) => ACTIVE_FIRST(a, b, isDone));
  const openWos = sortedWos.filter((w) => !isDone(w.status));
  const closedWos = sortedWos.filter((w) => isDone(w.status));
  const liveAgents = agentList.filter((a) => a.status !== "archived");
  const archived = agentList.length - liveAgents.length;
  const sortedAgents = [...liveAgents].sort((a, b) => ACTIVE_FIRST(a, b, (s) => s === "stopped"));
  // 交接过来、还没挂任务单的单列（m2-spec 2.3，isUntrackedAgent）：登记前状态板也单列它们。Dot 自己没挂单派的留在上面。
  const untracked = sortedAgents.filter(isUntrackedAgent);
  const tracked = sortedAgents.filter((a) => !isUntrackedAgent(a));
  const mailList = [...(mails.data?.items ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
  const infoList = [...(infos.data?.items ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
  const myMerges = (merges.data?.items ?? []).filter((m) => m.dotId === dotId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <>
      <DrawerSection title="任务单" count={openWos.length || null} more={<a className="link" href={links.workOrders({ dotId })}>任务单看板</a>}>
        <ErrorBox error={wos.error} />
        {sortedWos.length === 0 ? (
          <Empty>还没有任务单</Empty>
        ) : (
          <>
            {openWos.length > 0 ? (
              <Rows>
                {openWos.map((w) => (
                  <WorkOrderRow key={w.id} wo={w} idx={idx} />
                ))}
              </Rows>
            ) : (
              <p className="cv-hint">没有在办的任务单</p>
            )}
            {closedWos.length > 0 && (
              <Fold className="cv-more" summary={<span>已结束的 {closedWos.length} 张</span>}>
                <Rows>
                  {closedWos.map((w) => (
                    <WorkOrderRow key={w.id} wo={w} idx={idx} />
                  ))}
                </Rows>
              </Fold>
            )}
          </>
        )}
      </DrawerSection>
      <DrawerSection title="Agent" count={tracked.length || null} more={<a className="link" href={links.agents({ dotId })}>全部</a>}>
        <ErrorBox error={agents.error} />
        {/* 只有未挂任务单的 Agent 时，不能写"没有在用的 Agent"。 */}
        {tracked.length ? <AgentRows agents={tracked} /> : <Empty>{untracked.length ? "没有挂在任务单上的 Agent" : "没有在用的 Agent"}</Empty>}
        {archived > 0 && <p className="cv-hint">另有 {archived} 个已归档</p>}
      </DrawerSection>
      {untracked.length > 0 && (
        <DrawerSection title={<span title="你交给它接管、还没登记进任务单的 Agent">未挂任务单的 Agent</span>} count={untracked.length}>
          <AgentRows agents={untracked} />
        </DrawerSection>
      )}
      <DrawerSection title="Dot 消息">
        <ErrorBox error={mails.error} />
        {mailList.length ? (
          <div className="cv-mails">
            {mailList.map((m) => (
              <DotMailCard key={m.id} mail={m} />
            ))}
          </div>
        ) : (
          <Empty>没有 Dot 之间的消息</Empty>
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
      <DrawerSection title="合并记录">
        <ErrorBox error={merges.error} />
        {myMerges.length ? (
          <Rows>
            {myMerges.map((m) => (
              <MergeRow key={m.id} m={m} />
            ))}
          </Rows>
        ) : (
          <Empty>还没有合并</Empty>
        )}
      </DrawerSection>
    </>
  );
}
