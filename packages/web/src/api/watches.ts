// SPDX-License-Identifier: GPL-3.0-or-later
import { useQuery } from "@tanstack/react-query";
import type { WatchDraft, WatchItem, WatchPage, WatchPreview } from "@opendots/contracts";
import type { ApiClient } from "./client.ts";
import { useActivityDisconnected } from "./activity.ts";
import { useServices } from "./services.ts";

export const watchesKey = (dotId?: string) => ["watches", dotId ?? "all"] as const;
export const watchDraft = (item: WatchItem): WatchDraft => ({ title: item.title, timeZone: item.timeZone,
  expiresAt: item.expiresAt, rule: { ...item.rule } });
export function fetchWatches(api: ApiClient, dotId?: string) {
  return api.get<WatchPage>("/watches", dotId ? { dotId } : {});
}
export function useWatches(dotId?: string) {
  const { api } = useServices();
  const disconnected = useActivityDisconnected();
  return useQuery({ queryKey: watchesKey(dotId), queryFn: () => fetchWatches(api, dotId), enabled: !disconnected,
    retry: false, gcTime: 0, staleTime: 0, refetchOnMount: "always", refetchInterval: disconnected ? false : 15_000 });
}
export type WatchPreviewInput = { dotId: string; text: string; timeZone: string; id?: string; revision?: number; draft?: WatchDraft };
export const previewWatch = (api: ApiClient, input: WatchPreviewInput) => api.post<WatchPreview>("/watches", { action: "preview", ...input });
export type WatchChange =
  | { action: "create" | "edit"; dotId: string; id?: string; revision?: number; draft: WatchDraft; proof: string }
  | { action: "pause" | "resume" | "delete" | "read"; dotId: string; id: string; revision: number };
export const changeWatch = (api: ApiClient, input: WatchChange, commandId: string) => api.post<WatchPage>("/watches", { ...input, commandId });

export function watchTime(value: number | null, timeZone?: string): string {
  if (value === null || !Number.isFinite(value)) return "尚无记录";
  try { return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short", ...(timeZone && { timeZone }) }).format(value); }
  catch { return new Date(value).toISOString(); }
}
export function localDateInput(value: number): string {
  if (!Number.isFinite(value)) return "";
  const d = new Date(value);
  return new Date(value - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
export const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
