// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱（m1-spec 8、D-161）：左栏是要你回复的请求，右栏是只需要你看的通知。
import { useState } from "react";
import type { RequestKind } from "@opendots/contracts";
import { useNotifications, useRequests } from "../../api/queries.ts";
import { useMutation } from "@tanstack/react-query";
import { commands } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { qk } from "../../api/keys.ts";
import { NotificationCard } from "../../components/NotificationCard.tsx";
import { RequestCard } from "../../components/RequestCard.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { requestKind } from "../../i18n/zh.ts";

/** 阻塞 Agent 的审批排在最前，其次是派活批准和其他平台请求，最后是提问；同类按时间先后。 */
const KIND_ORDER: Record<RequestKind, number> = {
  agent_approval: 0,
  spawn_approval: 1,
  command_config_approval: 2,
  workspace_request: 3,
  agent_question: 4,
  dot_question: 5,
  // 里程碑 2 的平台请求（F 块定位置）。
  dot_proposal: 3,
  info_approval: 3,
};

function RequestsColumn() {
  const requests = useRequests("pending");
  const [kind, setKind] = useState<RequestKind | "">("");
  const items = [...(requests.data?.items ?? [])]
    .filter((r) => !kind || r.kind === kind)
    .sort((a, b) => Number(b.isBlocking) - Number(a.isBlocking) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.createdAt.localeCompare(b.createdAt));
  return (
    <section>
      <div className="col-head">
        <h2>要你回复的</h2>
        <span className="count strong">{requests.data?.items.length ?? 0}</span>
        <span className="spacer" />
        <select style={{ width: "auto" }} value={kind} onChange={(e) => setKind(e.target.value as RequestKind | "")} aria-label="按种类筛选">
          <option value="">全部种类</option>
          {(Object.keys(KIND_ORDER) as RequestKind[]).map((k) => (
            <option key={k} value={k}>
              {requestKind[k]}
            </option>
          ))}
        </select>
      </div>
      {requests.isPending ? (
        <Loading />
      ) : requests.error ? (
        <ErrorBox error={requests.error} />
      ) : items.length === 0 ? (
        <Empty>没有待处理的请求</Empty>
      ) : (
        items.map((r) => <RequestCard key={r.id} request={r} />)
      )}
    </section>
  );
}

function NotificationsColumn() {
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
    <section>
      <div className="col-head">
        <h2>通知</h2>
        <span className="count">{items.length}</span>
        <span className="spacer" />
        {items.length > 1 && (
          <button type="button" className="small" disabled={readAll.isPending} onClick={() => readAll.mutate(items.map((n) => n.id))}>
            全部标为已读
          </button>
        )}
      </div>
      <ErrorBox error={readAll.error} />
      {notifications.isPending ? (
        <Loading />
      ) : notifications.error ? (
        <ErrorBox error={notifications.error} />
      ) : items.length === 0 ? (
        <Empty>没有未读通知</Empty>
      ) : (
        items.map((n) => <NotificationCard key={n.id} notification={n} />)
      )}
    </section>
  );
}

export function InboxPage() {
  return (
    <div className="page">
      <div className="page-head">
        <h1>收件箱</h1>
      </div>
      <div className="inbox">
        <RequestsColumn />
        <NotificationsColumn />
      </div>
    </div>
  );
}
