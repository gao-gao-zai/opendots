// SPDX-License-Identifier: GPL-3.0-or-later
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QuotaOverview } from "@opendots/contracts";
import { ReadOnlyError, useReadOnly } from "../lib/readOnly.ts";
import type { ApiClient } from "./client.ts";
import { commands, useCommand } from "./commands.ts";
import { qk } from "./keys.ts";
import { useServices } from "./services.ts";

/** GET only reads the server snapshot. POST may contact an upstream, without a model message. */
export const quotaCalls = {
  read: (api: ApiClient, dotId?: string) => api.get<QuotaOverview>("/quotas", dotId ? { dotId } : undefined),
  refresh: (api: ApiClient, id?: string) => api.post<QuotaOverview>("/quotas/refresh", id === undefined ? {} : { id }),
};

export function useQuotas(dotId?: string) {
  const { api } = useServices();
  return useQuery({
    queryKey: dotId ? qk.dotQuotas(dotId) : qk.quotas(),
    queryFn: () => quotaCalls.read(api, dotId),
    // Account events invalidate this immediately. Poll the local snapshot for background probes and resets.
    refetchOnWindowFocus: "always", refetchOnMount: dotId ? "always" : true,
    refetchInterval: query => query.state.data?.refreshing ? 2_000 : dotId ? 10_000 : 30_000,
    refetchIntervalInBackground: false,
    ...(dotId && { gcTime: 0 }),
  });
}

export function useQuotaActions() {
  const { api } = useServices();
  const qc = useQueryClient();
  const readOnly = useReadOnly();
  const save = async (data: QuotaOverview) => {
    // A previously pending snapshot GET must not replace the action's newer result.
    await qc.cancelQueries({ queryKey: qk.quotas() });
    qc.setQueryData(qk.quotas(), data);
    // Refresh responses are global. Re-resolve the active Dot, even if its brain changed mid-flight.
    await qc.invalidateQueries({ queryKey: qk.dotQuotas() });
  };
  const refresh = useMutation({
    mutationFn: (id: string | undefined) => readOnly ? Promise.reject(new ReadOnlyError()) : quotaCalls.refresh(api, id),
    onSuccess: save,
  });
  const automatic = useCommand((enabled: boolean) => commands.settingsUpdate({ quotaAutoRefresh: enabled }), {
    invalidate: () => [qk.settings(), qk.quotas()],
    onSuccess: () => { void qc.invalidateQueries({ queryKey: qk.quotas() }); },
  });
  return { refresh, automatic };
}
