// SPDX-License-Identifier: GPL-3.0-or-later
// Passive quota samples: only upstream quota fields; no account identifiers, messages or context usage.
import { z } from "zod";

const Epoch = z.number().finite().nonnegative().max(8_640_000_000_000);
const Percent = z.number().finite().nonnegative();
const Decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/).max(80);
export const CodexQuotaWindow = z.object({
  usedPercent: Percent,
  windowDurationMins: z.number().finite().nonnegative().nullable().optional(),
  resetsAt: Epoch.nullable(),
});
export const CodexQuotaSample = z.object({
  primary: CodexQuotaWindow.nullable(),
  secondary: CodexQuotaWindow.nullable(),
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: Decimal.nullable() }).nullable().optional(),
  individualLimit: z.object({ limit: Decimal, used: Decimal, remainingPercent: Percent, resetsAt: Epoch }).nullable().optional(),
  spendControlReached: z.boolean().nullable().optional(),
  rateLimitReachedType: z.enum(["rate_limit_reached", "workspace_owner_credits_depleted", "workspace_member_credits_depleted", "workspace_owner_usage_limit_reached", "workspace_member_usage_limit_reached"]).nullable().optional(),
});
export const ClaudeQuotaSample = z.object({
  status: z.enum(["allowed", "allowed_warning", "rejected"]),
  utilization: z.number().finite().nonnegative().optional(),
  resetsAt: Epoch.optional(),
  rateLimitType: z.string().regex(/^[a-zA-Z0-9_.:-]{1,80}$/).optional(),
});
/** Compatible with Agent lastSnapshot.raw: Codex primary/secondary, Claude rate_limit_info. */
export const AccountQuotaSample = z.union([CodexQuotaSample, ClaudeQuotaSample]);
export type AccountQuotaSample = z.infer<typeof AccountQuotaSample>;
