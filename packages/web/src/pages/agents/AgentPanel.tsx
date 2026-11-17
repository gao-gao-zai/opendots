// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一个 Agent（样稿 dot-drawer.html 的 Agent 面板）：状态、任务单 / Dot / 工作区 / 权限 / 最近活动、
// 等你处理的请求（审批、提问，按钮就在手边）、最近一次汇报的摘要、用量；底部"打开完整时间线"。
// 任务单列表、Agent 页、Dot 页的抽屉都用这一个：
//   <AgentPanel agentId={id} onOpenWorkOrder={(id) => d.push({ kind: "wo", id })} />
import { useAgent, useAgentTurns, useRequests } from "../../api/queries.ts";
import { DrawerPanel, DrawerSection } from "../../components/Drawer.tsx";
import { KeyValue } from "../../components/Layout.tsx";
import { RequestCard } from "../../components/RequestCard.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { label, reportStatus } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { DayTime, DotChip } from "../work-orders/WorkOrderBits.tsx";
import { AgentStatusDot, AgentWorkOrder, PermissionText, WorkspaceName, statusNote, usageText } from "./AgentBits.tsx";

/** 这个 Agent 等你处理的请求（审批、提问）：抽屉里也能直接批。 */
function PendingRequests({ agentId }: { agentId: string }) {
  const pending = useRequests("pending");
  const mine = (pending.data?.items ?? []).filter((r) => r.agentId === agentId).sort((x, y) => x.createdAt.localeCompare(y.createdAt));
  if (!mine.length) return null;
  return (
    <DrawerSection title="等你处理" count={mine.length}>
      <div className="ag-panel-reqs">
        {mine.map((r) => (
          <RequestCard key={r.id} request={r} />
        ))}
      </div>
    </DrawerSection>
  );
}

function LastReport({ agentId }: { agentId: string }) {
  const turns = useAgentTurns(agentId);
  const last = [...(turns.data?.items ?? [])].sort((a, b) => b.ordinal - a.ordinal).find((t) => t.report);
  if (!last?.report) return null;
  return (
    <DrawerSection title={`汇报摘要 · ${label(reportStatus, last.report.status)}`}>
      <p className="wo-desc msg-text">{last.report.summary}</p>
    </DrawerSection>
  );
}

export function AgentPanel({ agentId, onOpenWorkOrder }: { agentId: string; onOpenWorkOrder?: (workOrderId: string) => void }) {
  const q = useAgent(agentId);
  const a = q.data;
  return (
    <DrawerPanel kicker="Agent" title={a?.title} footer={<a className="link" href={links.agent(agentId)}>打开完整时间线</a>}>
      {q.isPending ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        a && (
          <>
            <section className="drawer-sec">
              <div className="ag-panel-status">
                <AgentStatusDot a={a} />
                {statusNote(a) && <span className="muted small">{statusNote(a)}</span>}
              </div>
              <div className="wo-head-kv">
                <KeyValue
                  items={[
                    ["任务单", <AgentWorkOrder key="w" a={a} onOpen={onOpenWorkOrder} />],
                    ["Dot", <DotChip key="d" dotId={a.dotId} empty="你直接管" />],
                    ["工作区", <WorkspaceName key="ws" workspaceId={a.workspaceId} />],
                    ["权限", <PermissionText key="p" a={a} />],
                    ["最近活动", <DayTime key="t" iso={a.lastActivityAt ?? a.updatedAt} />],
                  ]}
                />
              </div>
            </section>
            <PendingRequests agentId={agentId} />
            <LastReport agentId={agentId} />
            <DrawerSection title="用量">
              <div className="stats">
                <div className="stat">
                  <div className="k">上下文</div>
                  <div className="v">{usageText(a)}</div>
                </div>
                <div className="stat">
                  <div className="k">轮次</div>
                  <div className="v">
                    {a.turnCount}
                    <small>轮</small>
                  </div>
                </div>
              </div>
            </DrawerSection>
          </>
        )
      )}
    </DrawerPanel>
  );
}
