// SPDX-License-Identifier: GPL-3.0-or-later
import { useQuery } from "@tanstack/react-query";
import type { ConversationSuggestion, Dot } from "@opendots/contracts";
import { ApiRequestError } from "../../api/client.ts";
import { useServices } from "../../api/services.ts";
export type DialogueReference = { kind: "message"; sessionId: string; ordinal: number } | { kind: "work_order"; id: string; revision: number } | {kind:"reply";id:string};
export type ReplyReference = { reference: DialogueReference; title: string; updatedAt: string | number };
export type DialogueItem = { id: string; text: string; materialDigest?: string; reference?: DialogueReference; contextIds?: string[]; suggestion?: ConversationSuggestion; state: "queued" | "answering" | "answered" | "failed" | "cancelled"; answer?: string; error?: string; createdAt: number; updatedAt: number };
export type ConversationPlanChoice = { id: string; original: string; draft: string };
export type DialoguePage = { items: DialogueItem[]; experienceProjects?: import("./experienceSelection.ts").ExperienceProject[]; model: { available: boolean; revision:string; reason?: string; brain?: "api" | "codex" | "claude"; confirmationRequired?: boolean } };
export const dialoguePath = (id: string) => `/dots/${encodeURIComponent(id)}/dialogue`;
export const dialogueKey = (dot: Pick<Dot, "id" | "currentSessionId" | "contextGeneration">) => ["restrictedDialogue", dot.id, dot.currentSessionId, dot.contextGeneration ?? 1] as const;
export const dialogueOrigin = (dot: Pick<Dot, "currentSessionId" | "contextGeneration">) => ({ sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 });
/** These are visible records in the current browser/Dot scope, never a task index.
 * A follow-up can be selected again, but only its own displayed question/answer
 * is sent: contextIds are not recursively expanded. */
export function recentDialogueContext(items: readonly DialogueItem[]): DialogueItem[] {
  return items.filter(item => item.state === "answered" && !!item.answer?.trim() && !item.reference && !item.materialDigest)
    .slice().sort((a, b) => a.createdAt - b.createdAt).slice(-3);
}
export function useDialogue(dot: Dot, poll = false) {
  const { api } = useServices();
  return useQuery({ queryKey: dialogueKey(dot), queryFn: () => api.get<DialoguePage>(dialoguePath(dot.id), { ...dialogueOrigin(dot), sessionId: dot.currentSessionId ?? "" }), retry: false, refetchInterval: query => !poll || query.state.error instanceof ApiRequestError && query.state.error.status === 404 ? false : query.state.data?.items.some(item=>item.state === "queued" || item.state === "answering") ? 1000 : 10000 });
}
export function dialogueDraftKey(dot: Pick<Dot, "id" | "currentSessionId" | "contextGeneration">, reference?: DialogueReference) {
  return "opendots:dialogue-draft:" + JSON.stringify([dot.id, dot.currentSessionId, dot.contextGeneration ?? 1, reference ?? null]);
}
export function readDialogueDraft(key: string): string {
  try { return typeof sessionStorage === "undefined" ? "" : sessionStorage.getItem(key) ?? ""; } catch { return ""; }
}
export function saveDialogueDraft(key: string, text: string) {
  try { if (text) sessionStorage.setItem(key, text); else sessionStorage.removeItem(key); } catch { /* The mounted composer still retains its text. */ }
}
