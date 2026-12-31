// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { ConfigField, validConfigValue, type ConfigValue } from "./config-changes.ts";
import { ObjectEdit, objectTextIsSafe } from "./config-objects.ts";
import { PATROL_MIN_INTERVAL_MIN } from "./settings.ts";
import { BotDraft, BotPlatform } from "./messaging.ts";

// External agents can send one declarative difference. No command, path, approval or credential is accepted.
const globalEdit = z.strictObject({
  field: ConfigField.exclude(["patrolIntervalMin"]),
  value: z.union([z.number(), z.boolean(), z.string().max(32), z.null()]),
}).refine(e => validConfigValue(e.field, e.value) &&
  (e.field !== "patrol.intervalMin" || typeof e.value === "number" && e.value >= PATROL_MIN_INTERVAL_MIN));
const model = z.string().max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:+-]*$/)
  .refine(v => !v.includes("..") && !v.includes("://") && objectTextIsSafe(v));
const guide = z.string().min(1).max(8000).refine(objectTextIsSafe).nullable();
const reasoning = z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).nullable();
const context = z.int().positive().max(10_000_000).nullable();
export const REFERENCE_FIELDS = {
  defaultOrchestrationGuide: guide, defaultChiefOrchestrationGuide: guide,
  "agents.defaultRuntime": z.string().regex(/^rt[_:][a-zA-Z0-9._:-]{1,180}$/),
  "codex.defaultModel": model.nullable(),
  "info.model.modelId": model, "info.model.reasoning": reasoning, "info.model.contextWindow": context,
  "approvalReview.model.modelId": model, "approvalReview.model.reasoning": reasoning, "approvalReview.model.contextWindow": context,
};
export const ReferenceEdit = z.strictObject({
  field: z.enum(Object.keys(REFERENCE_FIELDS) as (keyof typeof REFERENCE_FIELDS)[]),
  value: z.union([z.number(), z.string().max(8000), z.null()]),
}).refine(e => REFERENCE_FIELDS[e.field].safeParse(e.value).success);
export type ReferenceEdit = z.infer<typeof ReferenceEdit>;

export const ConfigEdit = z.union([globalEdit, ReferenceEdit, ObjectEdit]);
export type ConfigEdit = z.infer<typeof ConfigEdit>;
export const AgentDraft = z.union([ConfigEdit, BotDraft]);
export type AgentDraft = z.infer<typeof AgentDraft>;
export const DraftDestination = z.union([z.literal("settings"), BotPlatform]);
export type DraftDestination = z.infer<typeof DraftDestination>;
export const ReceiveDraft = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("open"), tokenId: z.string().min(1).max(256), destination: DraftDestination }),
  z.strictObject({ action: z.literal("take"), id: z.uuid() }),
  z.strictObject({ action: z.literal("cancel"), id: z.uuid() }),
]);
export interface DraftWindow { id: string; expires: number; draft?: AgentDraft }

export const ImportChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), edit: ConfigEdit }),
  z.strictObject({ action: z.literal("restore"), id: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ action: z.literal("apply"), id: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/),
    passphrase: z.string().min(1).max(4096) }),
]);
export type ImportChange = z.infer<typeof ImportChange>;
export interface ImportPreview {
  id: string; digest: string; expires: number;
  label: string; field: string; targetLabel: string; target?: string;
  before: ConfigValue; after: ConfigValue; impact: string;
}

/** Main-console only receipt. Historical values stay in the import service. */
export interface ImportApplied { id: string; digest: string; saved: true; commandId: string; verified: boolean; canRestore: boolean }
