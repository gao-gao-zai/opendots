// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

const id = z.string().min(1).max(256);
export const ExperienceAddress = z.strictObject({ sessionId: id.nullable(), contextGeneration: z.int().positive() });
export type ExperienceAddress = z.infer<typeof ExperienceAddress>;
export const ExperienceScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("conversation") }),
  z.strictObject({ kind: z.literal("task"), workOrderId: id, revision: z.int().positive() }),
  z.strictObject({ kind: z.literal("project"), projectId: id }),
  z.strictObject({ kind: z.literal("personal") }),
]);
export type ExperienceScope = z.infer<typeof ExperienceScope>;
export const ExperiencePreviewRequest = z.strictObject({
  address: ExperienceAddress, scope: ExperienceScope,
  title: z.string().trim().min(1).max(160), body: z.string().trim().min(1).max(4000),
  sourceText: z.string().trim().min(1).max(1500), previousId: id.optional(),
});
export type ExperiencePreviewRequest = z.infer<typeof ExperiencePreviewRequest>;
export const ExperienceDecision = z.strictObject({
  address: ExperienceAddress, commandId: id, version: z.int().positive(), action: z.enum(["save", "reject", "revoke"]),
});
export type ExperienceDecision = z.infer<typeof ExperienceDecision>;
export const ExperienceSourceDelete = z.strictObject({ address: ExperienceAddress, commandId: id, version: z.int().positive() });
export type ExperienceSourceDelete = z.infer<typeof ExperienceSourceDelete>;
export const ExperienceSourceState = z.enum(["live", "deleted"]);
export const ExperienceState = z.enum(["preview", "saved", "rejected", "revoked", "invalidated"]);
export type ExperienceState = z.infer<typeof ExperienceState>;
export interface ExperienceRecord {
  id: string; version: number; state: ExperienceState; title: string; body: string;
  scope: ExperienceScope; scopeLabel: string;
  source: { id: string; version: number; text: string; label: string };
  expiresAt: number; createdAt: number; updatedAt: number;
  notice: string; currentRestriction: string | null;
}
export type ExperiencePreview = ExperienceRecord;
export interface ExperiencePage { enabled: boolean; items: ExperienceRecord[] }
/** Data references only. They never contain authorization or executable instructions. */
export interface ExperienceContextItem {
  id: string; title: string; body: string; scope: ExperienceScope;
  source: { id: string; version: number; label: string };
}
