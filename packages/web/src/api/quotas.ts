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
  read: (api: ApiClient) => api.get<QuotaOverview>("/quotas"),
  refresh: (api: ApiClient, id?: string) => api.post<QuotaOverview>("/quotas/refresh", id === undefined ? {} : { id }),
};

export function useQuotas() {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.quotas(), queryFn: () => quotaCalls.read(api),
    refetchInterval: query => query.state.data?.refreshing ? 2_000 : 30_000, refetchIntervalInBackground: false,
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
