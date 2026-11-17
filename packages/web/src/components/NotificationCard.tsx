// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里的一条通知（D-161）：只需要你看，可以标为已读。样子照设计稿 inbox.html 的通知行：
// 左边一个未读的蓝点和种类图标，中间标题、正文和出处，右边时间；读过的标题变灰（styles/conversation.css 的 cv-ntf）。
// 里程碑 2 的通知可能挂在任务单上（workOrderId）；MCP 工具变了的通知带去设置页重新确认（m2-spec 4.3）。
// 里程碑 3（m3-spec 9.2、7.8）：总 Dot 改了档案的通知链到档案历史；压缩失败的链到 Dot 对话页，
// Dot 现在还需要时附"重试压缩"（先确认，要花钱）。
import { useState } from "react";
import type { Notification, NotificationKind } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { useDot } from "../api/queries.ts";
import { label, notificationKind, t } from "../i18n/zh.ts";
import { COMPACT_NOW_CONFIRM, compactRetryAllowed } from "../lib/compactConfirm.ts";
import { links } from "../lib/router.ts";
import { When } from "../pages/dots/When.tsx";
import { Button } from "./Button.tsx";
import { ConfirmDialog } from "./Dialog.tsx";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";
import { AgentLink, DotLink, WorkOrderLink } from "./links.tsx";
import { ErrorBox, MetaLine } from "./ui.tsx";

/** 通知种类的图标：压缩和上下文用 activity，档案和记忆用 book，信息搜集用 globe，其余用 info。 */
function iconOf(kind: NotificationKind): IconName {
  if (/compact|context|usage/.test(kind)) return "activity";
  if (/profile|memory/.test(kind)) return "book";
  if (/info|mcp/.test(kind)) return "globe";
  if (/fail|error|leak/.test(kind)) return "alert";
  if (/work_order|merge/.test(kind)) return "clipboard";
  return "info";
}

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
  const [asking, setAsking] = useState(false);
  const canRetry = compactKind && (compact.isSuccess || compactRetryAllowed(n.kind, dot.data));
  const unread = n.status === "unread";
  const kindText = label(notificationKind, n.kind);
  return (
    <div className={`cv-ntf${unread ? "" : " is-read"}`}>
      <span className="cv-ntf-dot" title={unread ? "未读" : "已读"} />
      <Icon name={iconOf(n.kind)} className="cv-ntf-icon" label={kindText} />
      <div className="cv-ntf-main">
        <div className="cv-ntf-title">{n.title}</div>
        {n.body && <div className="cv-ntf-body msg-text">{n.body}</div>}
        <div className="cv-ntf-meta">
          <MetaLine
            parts={[
              kindText,
              n.dotId && <DotLink dotId={n.dotId} />,
              n.agentId && <AgentLink agentId={n.agentId} />,
              n.workOrderId && <WorkOrderLink workOrderId={n.workOrderId} />,
            ]}
          />
        </div>
        {(n.kind === "info_mcp_changed" || n.kind === "user_profile_changed" || (compactKind && n.dotId) || unread) && (
          <div className="cv-ntf-actions">
            {n.kind === "info_mcp_changed" && (
              <a className="link" href={links.settings("info")}>
                去信息搜集设置里重新确认
              </a>
            )}
            {n.kind === "user_profile_changed" && (
              <a className="link" href={links.profile(true)}>
                看档案的历史（可以撤销）
              </a>
            )}
            {compactKind && n.dotId && (
              <a className="link" href={links.dot(n.dotId)}>
                去对话页
              </a>
            )}
            {compactKind && n.dotId && canRetry && (
              <Button size="sm" disabled={compact.isPending || compact.isSuccess} onClick={() => setAsking(true)}>
                {compact.isSuccess ? "已提交压缩" : "重试压缩"}
              </Button>
            )}
            {unread && (
              <Button size="sm" variant="ghost" disabled={read.isPending} onClick={() => read.mutate()}>
                {t.common.markRead}
              </Button>
            )}
          </div>
        )}
        <ErrorBox error={compact.error} />
        <ErrorBox error={read.error} />
      </div>
      <span className="cv-ntf-time">
        <When iso={n.createdAt} />
      </span>
      {compactKind && n.dotId && canRetry && (
        <ConfirmDialog
          open={asking}
          title="重试压缩？"
          confirmLabel="开始压缩"
          confirmVariant="primary"
          pending={compact.isPending}
          onConfirm={() => compact.mutate(undefined, { onSettled: () => setAsking(false) })}
          onCancel={() => setAsking(false)}
        >
          {COMPACT_NOW_CONFIRM}
        </ConfirmDialog>
      )}
    </div>
  );
}
