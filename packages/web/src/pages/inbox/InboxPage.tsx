// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱（m1-spec 8、D-161）：上面"等你处理"是要你回复的请求，下面"通知"是只需要你看的。
// 一栏 960 宽（ListLayout），和任务单、记忆、设置的标题在同一个位置（设计样稿 v2 的 inbox.html）。
import { useState } from "react";
import type { RequestKind } from "@opendots/contracts";
import { useNotifications, useRequests } from "../../api/queries.ts";
import { useMutation } from "@tanstack/react-query";
import { commands } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { qk } from "../../api/keys.ts";
import { Button } from "../../components/Button.tsx";
import { ListLayout, Section } from "../../components/Layout.tsx";
import { NotificationCard } from "../../components/NotificationCard.tsx";
import { RequestCard } from "../../components/RequestCard.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { requestKind } from "../../i18n/zh.ts";
import { REQUEST_KIND_ORDER, sortRequests } from "../../lib/requests.ts";

/** 筛选下拉框按排序的先后列出种类。 */
const KINDS = (Object.keys(REQUEST_KIND_ORDER) as RequestKind[]).sort((a, b) => REQUEST_KIND_ORDER[a] - REQUEST_KIND_ORDER[b]);

function RequestsSection() {
  const requests = useRequests("pending");
  const [kind, setKind] = useState<RequestKind | "">("");
  const items = sortRequests((requests.data?.items ?? []).filter((r) => !kind || r.kind === kind));
  return (
    <Section
      className="inbox-sec"
      title="等你处理"
      count={requests.data?.items.length ?? 0}
      actions={
        <select className="filter" value={kind} onChange={(e) => setKind(e.target.value as RequestKind | "")} aria-label="按种类筛选">
          <option value="">全部种类</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {requestKind[k]}
            </option>
          ))}
        </select>
      }
    >
      {requests.isPending ? (
        <Loading />
      ) : requests.error ? (
        <ErrorBox error={requests.error} />
      ) : items.length === 0 ? (
        <Empty>没有待处理的请求</Empty>
      ) : (
        <div className="stack">
          {items.map((r) => (
            <RequestCard key={r.id} request={r} />
          ))}
        </div>
      )}
    </Section>
  );
}

function NotificationsSection() {
  const notifications = useNotifications("unread");
  const items = [...(notifications.data?.items ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const { api, live, queryClient } = useServices();
  // 一条条标为已读，每条都是独立的命令。
  const readAll = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) {
        const spec = commands.notificationRead(id);
        await api.command(spec.method, spec.path, spec.body);
      }
    },
    onSettled: () => {
      if (!live.isLive()) void queryClient.invalidateQueries({ queryKey: qk.notifications({ status: "unread" }) });
    },
  });
  return (
    <Section
      className="inbox-sec"
      title={
        <>
          通知
          {items.length > 0 && <span className="n inbox-unread-n">{items.length} 条未读</span>}
        </>
      }
      actions={
        items.length > 1 && (
          <Button variant="ghost" size="sm" icon="check" className="inbox-readall" disabled={readAll.isPending} onClick={() => readAll.mutate(items.map((n) => n.id))}>
            全部标为已读
          </Button>
        )
      }
    >
      <ErrorBox error={readAll.error} />
      {notifications.isPending ? (
        <Loading />
      ) : notifications.error ? (
        <ErrorBox error={notifications.error} />
      ) : items.length === 0 ? (
        <Empty>没有未读通知</Empty>
      ) : (
        <div className="inbox-notes">
          {items.map((n) => (
            <NotificationCard key={n.id} notification={n} />
          ))}
        </div>
      )}
    </Section>
  );
}

export function InboxPage() {
  return (
    <ListLayout title="收件箱">
      <RequestsSection />
      <NotificationsSection />
    </ListLayout>
  );
}
