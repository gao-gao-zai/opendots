// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里的一条通知（D-161）：只需要你看，可以标为已读。
// 里程碑 2 的通知可能挂在任务单上（workOrderId）；MCP 工具变了的通知带去设置页重新确认（m2-spec 4.3）。
// 里程碑 3（m3-spec 9.2、7.8）：总 Dot 改了档案的通知链到档案历史；压缩失败的链到 Dot 对话页，
// Dot 现在还需要时附"重试压缩"（先确认，要花钱）。
import type { Notification } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { useDot } from "../api/queries.ts";
import { label, notificationKind, t } from "../i18n/zh.ts";
import { compactRetryAllowed, confirmCompact } from "../lib/compactConfirm.ts";
import { links } from "../lib/router.ts";
import { AgentLink, DotLink, WorkOrderLink } from "./links.tsx";
import { ErrorBox, MetaLine, StatusBadge, Time } from "./ui.tsx";

export function NotificationCard({ notification: n }: { notification: Notification }) {
  const read = useCommand(() => commands.notificationRead(n.id), {
    invalidate: () => [qk.notifications({ status: "unread" })],
  });
  const compactKind = n.kind === "compaction_failed" || n.kind === "context_full";
  // 只为压缩相关的通知读 Dot：通知可能是旧的，看 Dot 现在要不要重试
  const dot = useDot(compactKind ? n.dotId : null);
  const compact = useCommand(() => commands.dotCompact(n.dotId ?? ""), {
    invalidate: () => (n.dotId ? [qk.dot(n.dotId), qk.dots(), qk.dotCompactions(n.dotId)] : []),
  });
  const canRetry = compactKind && (compact.isSuccess || compactRetryAllowed(n.kind, dot.data));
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
        {n.kind === "user_profile_changed" && (
          <div className="actions-row">
            <a href={links.profile(true)}>看档案的历史（可以撤销）</a>
          </div>
        )}
        {compactKind && n.dotId && (
          <div className="actions-row">
            <a href={links.dot(n.dotId)}>去对话页</a>
            {canRetry && (
              <button
                type="button"
                className="small"
                disabled={compact.isPending || compact.isSuccess}
                onClick={() => confirmCompact(() => compact.mutate())}
              >
                {compact.isSuccess ? "已提交压缩" : "重试压缩"}
              </button>
            )}
          </div>
        )}
        <ErrorBox error={compact.error} />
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
