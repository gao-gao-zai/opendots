// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

const choice = z.string().min(1).max(256).nullable();
/** The caller may edit content, but never a decision, execution pin or grant. */
export const PlanEdit = z.strictObject({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(6000),
  criterion: z.string().trim().min(1).max(1000),
  projectId: choice, workspaceId: choice, dotId: choice, runtimeId: choice,
  /** Earlier entries of this preview, never user-supplied order IDs. */
  dependsOn: z.array(z.int().min(0).max(63)).max(15).optional(),
  budgetUsd: z.number().positive().max(10000).nullable(),
});
export type PlanEdit = z.infer<typeof PlanEdit>;
export interface PlanOption { id: string; label: string; reason?: string }
export interface PlanItem extends PlanEdit {
  issues: string[];
  projects: PlanOption[];
  workspaces: PlanOption[];
  owners: PlanOption[];
  executors: PlanOption[];
  executorNotes?: { id: string; note: string }[];
  attempt?: { orderId: string; agentId: string; state: string; revision: number; goalId?: string; groupSize?: number;
    outcome?: "changed" | "waiting" | "verified" | "review" | "stopped" | "unknown" | "failed" | "active";
    note?: string; canPause?: boolean; };
}
export interface ConversationPlan {
  id: string;
  version: string;
  state: "preview" | "saved" | "partial" | "approved" | "discarded";
  text: string;
  sourceLabel?: string;
  decisions: string[];
  restrictions: string[];
  items: PlanItem[];
  expires: number;
  approveUntil: number;
}
