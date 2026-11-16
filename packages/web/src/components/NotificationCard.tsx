// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里的一条通知（D-161）：只需要你看，可以标为已读。
// 里程碑 2 的通知可能挂在任务单上（workOrderId）；MCP 工具变了的通知带去设置页重新确认（m2-spec 4.3）。
import type { Notification } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { label, notificationKind, t } from "../i18n/zh.ts";
import { links } from "../lib/router.ts";
import { AgentLink, DotLink, WorkOrderLink } from "./links.tsx";
import { ErrorBox, MetaLine, StatusBadge, Time } from "./ui.tsx";

export function NotificationCard({ notification: n }: { notification: Notification }) {
  const read = useCommand(() => commands.notificationRead(n.id), {
    invalidate: () => [qk.notifications({ status: "unread" })],
  });
  return (
    <div className="card">
      <div className="card-head">
        <StatusBadge status={n.status} text={label(notificationKind, n.kind)} />
        <strong>{n.title}</strong>
        <span className="spacer" />
        <MetaLine
          parts={[
            n.dotId && <DotLink dotId={n.dotId} />,
            n.agentId && <AgentLink agentId={n.agentId} />,
            n.workOrderId && <WorkOrderLink workOrderId={n.workOrderId} />,
            <Time iso={n.createdAt} />,
          ]}
        />
      </div>
      <div className="card-body">
        {n.body && <div className="msg-text">{n.body}</div>}
        {n.kind === "info_mcp_changed" && (
          <div className="actions-row">
            <a href={links.settings("info")}>去信息搜集设置里重新确认</a>
          </div>
        )}
        {n.status === "unread" && (
          <div className="actions-row">
            <button type="button" className="small" disabled={read.isPending} onClick={() => read.mutate()}>
              {t.common.markRead}
            </button>
          </div>
        )}
        <ErrorBox error={read.error} />
      </div>
    </div>
  );
}
