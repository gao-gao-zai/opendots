// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一个 Agent（设计稿 dot.html 的 ag-impl）：状态，任务单、Dot、工作区、权限、模型、最近活动；
// 停下、失败的原因；等你处理的请求；用量；任务简报。底下是"打开完整时间线"（Agent 详情页）。
import type { ReactNode } from "react";
import { useAgent, useDots, useProjects, useRequests, useWorkspaces } from "../../../api/queries.ts";
import { DrawerPanel, DrawerSection } from "../../../components/Drawer.tsx";
import { KeyValue } from "../../../components/Layout.tsx";
import { DotLink } from "../../../components/links.tsx";
import { RequestCard } from "../../../components/RequestCard.tsx";
import { Avatar, StatusDot, Tag } from "../../../components/Status.tsx";
import { ErrorBox, Fold, Loading } from "../../../components/ui.tsx";
import { agentStatus, label, preset as presetLabel, queuedReason } from "../../../i18n/zh.ts";
import { links } from "../../../lib/router.ts";
import { friendlyTime } from "../time.ts";
import { numLabel, useWorkOrderIndex } from "./workOrderIndex.ts";

function tokens(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : n.toLocaleString("zh-CN");
}

export function AgentPanel({ agentId }: { agentId: string }) {
  const agent = useAgent(agentId);
  const idx = useWorkOrderIndex();
  const dots = useDots();
  const workspaces = useWorkspaces();
  const projects = useProjects();
  const requests = useRequests("pending");
  const footer = (
    <a className="link cv-foot-link" href={links.agent(agentId)}>
      打开完整时间线
    </a>
  );
  const a = agent.data;
  if (!a) {
    return (
      <DrawerPanel kicker="Agent" title="Agent" footer={footer}>
        {agent.error ? <ErrorBox error={agent.error} /> : <Loading />}
      </DrawerPanel>
    );
  }
  const dotName = dots.data?.items.find((d) => d.id === a.dotId)?.name;
  const ws = workspaces.data?.items.find((w) => w.id === a.workspaceId);
  const project = ws ? projects.data?.items.find((p) => p.id === ws.projectId) : undefined;
  const mine = (requests.data?.items ?? []).filter((r) => r.agentId === a.id).sort((x, y) => x.createdAt.localeCompare(y.createdAt));
  const wo = a.workOrderId ? idx.byId.get(a.workOrderId) : undefined;
  const usage = a.usage;
  const status: ReactNode = (
    <>
      <StatusDot status={a.status} label={label(agentStatus, a.status)} />
      {a.status === "queued" && a.queuedReason && <span className="muted">{label(queuedReason, a.queuedReason)}</span>}
    </>
  );
  return (
    <DrawerPanel kicker="Agent" title={a.title} footer={footer}>
      <DrawerSection>
        <div className="cv-agent-st">{status}</div>
        <div className="cv-wo-kv">
          <KeyValue
            items={[
              a.workOrderId
                ? [
                    "任务单",
                    <a className="link" href={links.workOrder(a.workOrderId)}>
                      {numLabel(idx.numberOf(a.workOrderId))} {wo?.title ?? "任务单"}
                    </a>,
                  ]
                : ["任务单", <span className="muted">没有挂在任务单上</span>],
              a.dotId
                ? [
                    "Dot",
                    <>
                      {dotName && <Avatar name={dotName} />}
                      <DotLink dotId={a.dotId} />
                    </>,
                  ]
                : ["Dot", <span className="muted">还没交给 Dot</span>],
              [
                "工作区",
                ws ? (
                  <>
                    {project?.name}
                    <code className="cv-path" title={ws.path}>
                      {ws.path}
                    </code>
                  </>
                ) : (
                  <span className="muted">—</span>
                ),
              ],
              [
                "权限",
                <>
                  <Tag tone={a.preset === "full_access" ? "danger" : undefined}>{label(presetLabel, a.preset)}</Tag>
                  {a.network ? <Tag tone="danger">联网</Tag> : <Tag>不联网</Tag>}
                </>,
              ],
              a.model ? ["模型", `${a.model}${a.reasoningEffort ? ` · ${a.reasoningEffort}` : ""}`] : null,
              ["轮次", `${a.turnCount} 轮`],
              ["最近活动", a.lastActivityAt ? friendlyTime(a.lastActivityAt) : "—"],
              ["创建", `${friendlyTime(a.createdAt)} · ${a.createdBy === "user" ? "你建的" : "Dot 派的"}`],
            ]}
          />
        </div>
        {a.failReason && <div className="notice danger cv-wo-note">失败的原因：{a.failReason}</div>}
        {a.stopReason && <div className="notice info cv-wo-note">停下的原因：{a.stopReason}</div>}
      </DrawerSection>
      {mine.length > 0 && (
        <DrawerSection title="等你处理" count={mine.length}>
          <div className="cv-drawer-reqs">
            {mine.map((r) => (
              <RequestCard key={r.id} request={r} />
            ))}
          </div>
        </DrawerSection>
      )}
      {usage && (
        <DrawerSection title="用量">
          <div className="stats">
            <div className="stat" title={usage.isEstimate ? "平台估的" : undefined}>
              <div className="k">上下文</div>
              <div className="v">
                {tokens(usage.contextTokens)}
                {usage.window ? <small>/ {tokens(usage.window)}</small> : null}
              </div>
            </div>
            <div className="stat">
              <div className="k">累计 token</div>
              <div className="v">{tokens(usage.totalTokens)}</div>
            </div>
          </div>
        </DrawerSection>
      )}
      {a.brief && (
        <DrawerSection>
          <Fold summary={<span>任务简报</span>}>
            <div className="msg-text">{a.brief}</div>
          </Fold>
        </DrawerSection>
      )}
    </DrawerPanel>
  );
}
