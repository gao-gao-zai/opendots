// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
/** Closed action vocabulary; drafts never contain secrets, permissions or budgets. */
export const BuiltinSuggestionAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }).strict(),
  z.object({ type: z.literal("reprobe"), runtimeId: z.string().min(1) }).strict(),
  z.object({ type: z.literal("open_runtime"), runtimeId: z.string().min(1) }).strict(),
  z.object({ type: z.literal("open_settings"), runtimeId: z.string().min(1), prefill: z.object({ name: z.string().trim().min(1).max(80) }).strict().optional() }).strict(),
]);
export type BuiltinSuggestionAction = z.infer<typeof BuiltinSuggestionAction>;
