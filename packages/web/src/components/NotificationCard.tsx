// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里的一条通知（D-161）：只需要你看，可以标为已读。
// 里程碑 2 的通知可能挂在任务单上（workOrderId）；MCP 工具变了的通知带去设置页重新确认（m2-spec 4.3）。
// 里程碑 3（m3-spec 9.2、7.8）：总 Dot 改了档案的通知链到档案历史；压缩失败的链到 Dot 对话页，
// Dot 现在还需要时附"重试压缩"（先确认，要花钱）。
// 样子照设计样稿 v2 的收件箱（lists.css 的 .inbox-row）：一行一条，未读的前面有蓝点，后面是种类图标、正文和弱化的一行来源，
// 时间（"今天 09:31"这种写法，和请求卡一样）和"标为已读"靠右。
import { useState } from "react";
import type { Notification, NotificationKind } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { useDotCosts } from "../api/costs.ts";
import { useDot } from "../api/queries.ts";
import { label, notificationKind, t } from "../i18n/zh.ts";
import { compactNowConfirm, compactRetryAllowed } from "../lib/compactConfirm.ts";
import { links } from "../lib/router.ts";
import { friendlyTime } from "../pages/dots/time.ts";
import { When } from "../pages/dots/When.tsx";
import { Button, IconButton } from "./Button.tsx";
import { ConfirmDialog } from "./Dialog.tsx";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";
import { AgentLink, DotLink, WorkOrderLink } from "./links.tsx";
import { ErrorBox } from "./ui.tsx";

/** 正文里服务端写的 UTC 时间（"2026-11-27T00:00:00.000Z"）换成这台电脑的本地时间（审查 F-NT-2：令牌到期提醒）。 */
export function localizeIsoTimes(text: string, now: Date = new Date()): string {
  return text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/g, (iso) => friendlyTime(iso, now));
}

/** 每种通知前面的图标：只区分大类，颜色一律弱化（颜色只表达状态）。 */
const KIND_ICON: Partial<Record<NotificationKind, IconName>> = {
  agent_update: "bot",
  agent_limited_no_reset: "bot",
  work_order_stalled: "clipboard",
  work_order_overdue: "clipboard",
  work_order_unaccepted: "clipboard",
  work_order_closed: "clipboard",
  goal_follow_up: "clipboard",
  approval_waiting: "clock",
  question_waiting: "clock",
  usage_warning: "activity",
  restart_summary: "activity",
  dot_auto_paused: "pause",
  dot_error: "alert",
  init_failed: "alert",
  checkpoint_failed: "alert",
  stop_timed_out: "alert",
  codex_login_required: "alert",
  context_full: "message",
  compaction_failed: "message",
  dot_wake_limited: "message",
  merge_needs_clean_worktree: "folder",
  platform_lock_file: "folder",
  info_mcp_changed: "globe",
  user_profile_changed: "book",
};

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
  // 重试压缩要花钱：先在确认框里说清楚（和对话页的"现在压缩"同一段话）；框只在问的时候挂上
  const [asking, setAsking] = useState(false);
  // 按大脑说（审查 DOT-4）：Codex、Claude 上的 Dot 让对方压缩、还是这个会话；走不走订阅额度问花费接口
  const brainKind = dot.data?.brain?.kind ?? "api";
  const costs = useDotCosts(n.dotId, { enabled: asking && brainKind !== "api" });
  const canRetry = compactKind && (compact.isSuccess || compactRetryAllowed(n.kind, dot.data));
  const unread = n.status === "unread";
  const kindText = label(notificationKind, n.kind);
  return (
    <div className={`inbox-row${unread ? "" : " is-read"}`}>
      <span className="inbox-unread" title={unread ? "未读" : "已读"} />
      <Icon name={KIND_ICON[n.kind] ?? "info"} />
      <div className="inbox-row-main">
        <div className="inbox-row-text">{n.title}</div>
        {n.body && <div className="inbox-row-body msg-text">{localizeIsoTimes(n.body)}</div>}
        <div className="inbox-row-meta">
          <span>{kindText}</span>
          {n.dotId && (
            <>
              <span className="req-sep" aria-hidden="true">·</span>
              <DotLink dotId={n.dotId} />
            </>
          )}
          {n.agentId && (
            <>
              <span className="req-sep" aria-hidden="true">·</span>
              <AgentLink agentId={n.agentId} />
            </>
          )}
          {n.workOrderId && (
            <>
              <span className="req-sep" aria-hidden="true">·</span>
              <WorkOrderLink workOrderId={n.workOrderId} />
            </>
          )}
        </div>
        {n.kind === "info_mcp_changed" && (
          <div className="inbox-row-actions">
            <a href={links.settings("info")}>去信息搜集设置里重新确认</a>
          </div>
        )}
        {/* 令牌被领取、快到期：去令牌页（审查 F-NT-2） */}
        {(n.kind === "api_token_claimed" || n.kind === "api_token_expiring") && (
          <div className="inbox-row-actions">
            <a href={links.settings("tokens")}>{n.kind === "api_token_claimed" ? "去令牌页（不是你做的就吊销）" : "去令牌页"}</a>
          </div>
        )}
        {/* 换了安装位置：去令牌页复制新的 opendots-mcp 命令（m6-spec 4.9 第 2 点） */}
        {n.kind === "install_moved" && (
          <div className="inbox-row-actions">
            <a href={links.settings("tokens")}>去令牌页复制新的命令</a>
          </div>
        )}
        {/* 免安装版挪了位置，自启改成指向这一份：去常规页看"登录时启动"（m6-spec 6.5） */}
        {n.kind === "autostart_repointed" && (
          <div className="inbox-row-actions">
            <a href={links.settings("general")}>去设置看登录时启动</a>
          </div>
        )}
        {n.kind === "schedule_missed" && (
          <div className="inbox-row-actions">
            <a href={links.schedules(n.dotId ? { dotId: n.dotId } : {})}>去定时任务</a>
          </div>
        )}
        {n.kind === "user_profile_changed" && (
          <div className="inbox-row-actions">
            <a href={links.profile(true)}>看档案的历史（可以撤销）</a>
          </div>
        )}
        {compactKind && n.dotId && (
          <div className="inbox-row-actions">
            <a href={links.dot(n.dotId)}>去对话页</a>
            {canRetry && (
              <Button size="sm" disabled={compact.isPending || compact.isSuccess} onClick={() => setAsking(true)}>
                {compact.isSuccess ? "已提交压缩" : "重试压缩"}
              </Button>
            )}
          </div>
        )}
        <ErrorBox error={compact.error} />
        <ErrorBox error={read.error} />
      </div>
      <div className="inbox-row-side">
        <span className="inbox-row-time">
          <When iso={n.createdAt} />
        </span>
        {unread && <IconButton icon="check" size="sm" label={t.common.markRead} disabled={read.isPending} onClick={() => read.mutate()} />}
      </div>
      {asking && (
        <ConfirmDialog
          open
          title="重试压缩？"
          confirmLabel="开始压缩"
          confirmVariant="primary"
          pending={compact.isPending}
          onConfirm={() => compact.mutate(undefined, { onSettled: () => setAsking(false) })}
          onCancel={() => setAsking(false)}
        >
          {compactNowConfirm(brainKind, costs.data?.metered ?? null)}
        </ConfirmDialog>
      )}
    </div>
  );
}
