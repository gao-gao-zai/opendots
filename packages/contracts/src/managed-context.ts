// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import type { StepPlanDraft } from "./task-coordination.ts";

const id = z.string().min(1).max(256);
export const ManagedAddress = z.strictObject({ workOrderId: id, revision: z.number().int().positive(), sessionId: id.optional(), audience: z.string().regex(/^(?:bot|console):[a-f0-9]{64}$/).optional() });
export type ManagedAddress = z.infer<typeof ManagedAddress>;
export const ManagedBinding = ManagedAddress.extend({
  sessionId: id, dotId: id, goalId: id, scopeId: id, generation: z.number().int().positive(),
});
export type ManagedBinding = z.infer<typeof ManagedBinding>;
const text = { title: z.string().trim().min(1).max(160), body: z.string().trim().min(1).max(8192) };
export const MemoryShareDraft = z.strictObject({
  layer: z.enum(["personal", "role"]), target: z.enum(["resource", "dot"]), sourceId: id, sourceVersion: z.number().int().positive(),
  content: z.strictObject(text).optional(),
});
export type MemoryShareDraft = z.infer<typeof MemoryShareDraft>;
export const ManagedMemoryAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("save"), layer: z.enum(["task", "resource"]), ...text }),
  MemoryShareDraft.omit({ content: true }).extend({ kind: z.literal("share"), confirmed: z.literal(true), preview: id, ...text }),
  z.strictObject({ kind: z.literal("edit"), id, version: z.number().int().positive(), ...text }),
  z.strictObject({ kind: z.literal("restore"), id, version: z.number().int().positive(), from: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("delete"), id, version: z.int().positive() }),
]);
export type ManagedMemoryAction = z.infer<typeof ManagedMemoryAction>;
export interface ManagedMemory {
  id: string;
  layer: "personal" | "role" | "resource" | "task";
  title: string;
  body: string;
  sourceId: string | null;
  version: number;
  editable?: boolean;
  shareTarget?: MemoryShareDraft["target"] | null;
}
export interface OwnerMemory extends ManagedMemory {
  dotId: string;
  dotName: string;
  generation: number;
  workOrderId: string | null;
  revision: number | null;
  scopeKind: "project" | "host" | "materials" | null;
  resourceId: string | null;
  sourceVersion: number | null;
  state: "current" | "archived" | "legacy" | "history";
  sessionId: string | null;
}
export interface OwnerMemoryPage { items: OwnerMemory[]; more: boolean }
export interface ManagedContextView extends ManagedBinding {
  itemId: string;
  /** Local owner only; authenticated tool output, never inferred from arbitrary message text. */
  stepDrafts?: { messageId: string; requestId: string; draft: StepPlanDraft }[];
  messages: { id: string; kind: "user" | "report" | "summary" | "reply" | "wake"; text: string; requestState?: "queued" | "started" | "unknown" | "skipped" }[];
  memories: ManagedMemory[];
}
