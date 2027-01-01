// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Dot } from "@opendots/contracts";
import { resolveActivity, useActivityDisconnected } from "../../api/activity.ts";
import { activityContinuation } from "../../api/activityState.ts";
import { useServices } from "../../api/services.ts";
import type { ActivityReplyTarget } from "../../lib/router.ts";
import type { ReplyReference } from "../dots/dialogue.ts";
import { links } from "../../lib/router.ts";
import { Button } from "../../components/Button.tsx";
import { ErrorBox } from "../../components/ui.tsx";

/** A URL is a locator, not permission: reload the current projection before attaching a reply. */
export function ActivityReply({ dot, target, onReady }: {
  dot: Dot; target: ActivityReplyTarget; onReady: (reference: ReplyReference | null) => void;
}) {
  const { api } = useServices();
  const disconnected = useActivityDisconnected();
  const query = useQuery({ queryKey: ["activity", "continue", target, dot.currentSessionId, dot.contextGeneration],
    queryFn: async () => {
      const { item } = await resolveActivity(api, { dotId: dot.id }, target);
      const current = activityContinuation(item);
      if (!current || current.dotId !== dot.id || current.orderId !== target.orderId || current.revision !== target.revision)
        throw new Error("活动版本或负责人已变化，请回活动重新核实后继续聊。");
      return { reference: { kind: "work_order" as const, id: current.orderId, revision: current.revision }, title: item.title, updatedAt: item.updatedAt };
    }, enabled: !disconnected, retry: false, refetchOnMount: "always" });
  useEffect(() => {
    if (!disconnected && !query.isFetching && query.data && !query.error) onReady(query.data);
  }, [query.data, query.isFetching, query.error, disconnected, onReady]);

  return <>
    <a className="link" href={links.dot(dot.id)}>取消接续，返回普通对话</a>
    {(query.isPending || query.isFetching || disconnected) && <p className="notice" role="status">{disconnected ? "连接已中断，活动引用尚未核实。" : "正在核实接续对象与版本…"}</p>}
    {query.error && <><ErrorBox error={query.error} /><Button viewOnly size="sm" disabled={disconnected || query.isFetching} onClick={() => void query.refetch()}>重新核实引用</Button></>}
  </>;
}
