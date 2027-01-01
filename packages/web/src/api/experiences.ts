// SPDX-License-Identifier: GPL-3.0-or-later
import { useQuery } from "@tanstack/react-query";
import type { Dot, ExperienceAddress, ExperiencePage, ExperiencePreview, ExperiencePreviewRequest, ExperienceRecord } from "@opendots/contracts";
import type { ApiClient } from "./client.ts";
import { useServices } from "./services.ts";
import { useActivityDisconnected } from "./activity.ts";

export type ExperienceDot = Pick<Dot, "id" | "currentSessionId" | "contextGeneration">;
export const experienceAddress = (dot: ExperienceDot): ExperienceAddress => ({ sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 });
export const experiencesPath = (dotId: string) => `/dots/${encodeURIComponent(dotId)}/experiences`;
export const experiencesKey = (dot: ExperienceDot) => ["experiences", dot.id, experienceAddress(dot)] as const;
export const fetchExperiences = (api: ApiClient, dot: ExperienceDot) => api.get<ExperiencePage>(experiencesPath(dot.id), {
  sessionId: dot.currentSessionId ?? "", contextGeneration: dot.contextGeneration ?? 1,
});
export const previewExperience = (api: ApiClient, dotId: string, input: ExperiencePreviewRequest) => api.post<ExperiencePreview>(experiencesPath(dotId) + "/preview", { ...input });
export const experienceVisible = (item: ExperienceRecord) => item.state !== "invalidated" && !!item.source.text;
export const experienceCanSave = (item: ExperienceRecord, now: number) => experienceVisible(item) && item.state === "preview" && item.expiresAt > now;
export function useExperiences(dot: ExperienceDot, enabled = true) {
  const { api } = useServices();
  const disconnected = useActivityDisconnected();
  return useQuery({ queryKey: experiencesKey(dot), queryFn: () => fetchExperiences(api, dot), enabled: enabled && !disconnected,
    retry: false, gcTime: 0, staleTime: 0, refetchOnMount: "always", refetchInterval: enabled && !disconnected ? 15_000 : false });
}
