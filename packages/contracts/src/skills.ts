// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { DotRole, RuntimeKind } from "./enums.ts";

export const SkillPackage = z.object({
  id: z.string().min(1), skillId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/),
  version: z.string().min(1).max(80), contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  title: z.string().min(1).max(120), description: z.string().max(1000), body: z.string().min(1).max(100_000),
  resources: z.record(z.string(), z.string().max(100_000)).default({}),
  roles: z.array(DotRole).default(["chief", "specialist"]),
  targetKinds: z.array(z.enum(["workspace", "host"])).default(["workspace"]),
  requiredTools: z.array(z.string()).default([]), requiredAgentKinds: z.array(RuntimeKind).default([]),
  source: z.enum(["builtin", "imported"]), sourceUrl: z.string().nullable().default(null),
  enabled: z.boolean().default(true), createdAt: z.string(), updatedAt: z.string(),
});
export type SkillPackage = z.infer<typeof SkillPackage>;
export const EvidenceSourceKind = z.enum(["user_preference", "official_claim", "community_observation", "local_evaluation"]);
export const EvidenceClaim = z.object({
  text: z.string(), sourceKind: EvidenceSourceKind, sourceUrl: z.string().nullable(), checkedAt: z.string(),
  confidence: z.enum(["unverified", "reported", "reproduced"]),
});
export type EvidenceClaim = z.infer<typeof EvidenceClaim>;
export const ModelRole = z.enum(["design", "implementation", "report", "mechanical", "research"]);
export type ModelRole = z.infer<typeof ModelRole>;
const PriceNumbers = {
  inputPerM: z.number().nonnegative().nullable(), outputPerM: z.number().nonnegative().nullable(),
  cacheReadPerM: z.number().nonnegative().nullable().default(null), cacheWritePerM: z.number().nonnegative().nullable().default(null),
};
export const PriceCondition = z.object({
  description: z.string(), contextTokensGt: z.number().optional(), startsAt: z.string().optional(), endsAt: z.string().optional(),
  serviceTier: z.string().optional(), region: z.string().optional(), weekdays: z.array(z.number().int().min(0).max(6)).optional(),
  utcHours: z.array(z.number().min(0).max(24)).optional(), holidayExclusionCode: z.string().optional(),
  factor: z.number().positive().optional(), inputPerM: z.number().nonnegative().optional(), outputPerM: z.number().nonnegative().optional(),
  cacheReadPerM: z.number().nonnegative().optional(), cacheWritePerM: z.number().nonnegative().optional(),
});
export type PriceCondition = z.infer<typeof PriceCondition>;
export const ModelPricing = z.object({
  currency: z.literal("USD").default("USD"), unit: z.literal("million_tokens").default("million_tokens"), ...PriceNumbers,
  sourceKind: EvidenceSourceKind, sourceUrl: z.string().nullable(), checkedAt: z.string(), expiresAt: z.string().nullable(),
  conditions: z.array(PriceCondition).default([]),
});
export type ModelPricing = z.infer<typeof ModelPricing>;
export const ModelProfile = z.object({
  id: z.string().min(1), name: z.string().min(1), provider: z.string(), modelIds: z.array(z.string()).min(1),
  runtimeKinds: z.array(RuntimeKind), preferredRoles: z.array(ModelRole), avoidRoles: z.array(ModelRole).default([]),
  requiresSupervision: z.boolean().default(false), claims: z.array(EvidenceClaim).default([]), price: ModelPricing.nullable().default(null),
  enabled: z.boolean().default(true), userNotes: z.string().default(""), origin: z.enum(["builtin", "user"]),
  createdAt: z.string(), updatedAt: z.string(),
});
export type ModelProfile = z.infer<typeof ModelProfile>;
export const WorkflowPolicy = z.enum(["off", "ask_before_design_build"]);
export type WorkflowPolicy = z.infer<typeof WorkflowPolicy>;
export const DEFAULT_SKILL_IDS = ["model-routing", "claude-design-codex-build"];
export const REPLY_STYLE_VERSION = 1;
