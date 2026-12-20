// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

const id = z.string().min(1).max(256);
export const ManagedAddress = z.strictObject({ workOrderId: id, revision: z.number().int().positive(), sessionId: id.optional(), audience: z.string().regex(/^(?:bot|console):[a-f0-9]{64}$/).optional() });
export type ManagedAddress = z.infer<typeof ManagedAddress>;
export const ManagedBinding = ManagedAddress.extend({
  sessionId: id, dotId: id, goalId: id, scopeId: id, generation: z.number().int().positive(),
});
export type ManagedBinding = z.infer<typeof ManagedBinding>;
const text = { title: z.string().trim().min(1).max(160), body: z.string().trim().min(1).max(8192) };
export const ManagedMemoryAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("save"), layer: z.enum(["task", "resource"]), ...text }),
  z.strictObject({ kind: z.literal("share"), layer: z.enum(["personal", "role"]), sourceId: id, confirmed: z.literal(true), ...text }),
  z.strictObject({ kind: z.literal("delete"), id }),
]);
export type ManagedMemoryAction = z.infer<typeof ManagedMemoryAction>;
export interface ManagedMemory {
  id: string;
  layer: "personal" | "role" | "resource" | "task";
  title: string;
  body: string;
  sourceId: string | null;
}
export interface ManagedContextView extends ManagedBinding {
  itemId: string;
  messages: { id: string; kind: "user" | "report" | "summary" | "reply" | "wake"; text: string }[];
  memories: ManagedMemory[];
}
