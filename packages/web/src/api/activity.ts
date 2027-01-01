// SPDX-License-Identifier: GPL-3.0-or-later
import { useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { ActivityItem, ActivityPage } from "@opendots/contracts";
import { useServices } from "./services.ts";
import type { ApiClient } from "./client.ts";
import { activityKey, activityScope, type ActivityQuery, type ActivityScope } from "./activityState.ts";

const noSubscribe = () => () => {};
export function useActivityDisconnected() {
  const { live } = useServices();
  return !useSyncExternalStore(live.status?.subscribe ?? noSubscribe, () => live.isLive(), () => live.isLive());
}

export function fetchActivity(api: ApiClient, query: ActivityQuery): Promise<ActivityPage> {
  return api.post<ActivityPage>("/activity/query", { ...query, ...activityScope(query) });
}
export function resolveActivity(api: ApiClient, scope: ActivityScope, item: Pick<ActivityItem, "kind" | "id">) {
  return api.post<{ item: ActivityItem }>("/activity/resolve", { ...activityScope(scope), kind: item.kind, id: item.id });
}
export function useActivity(query: ActivityQuery, enabled = true) {
  const { api } = useServices();
  const disconnected = useActivityDisconnected();
  return useQuery({ queryKey: activityKey(query), queryFn: () => fetchActivity(api, query), enabled: enabled && !disconnected,
    retry: false, refetchOnMount: "always", ...(query.q && { gcTime: 0, refetchInterval: 60_000 }) });
}
