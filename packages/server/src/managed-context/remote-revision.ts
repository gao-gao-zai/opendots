// SPDX-License-Identifier: GPL-3.0-or-later
import { ManagedStep, OrderControl, WORK_ORDER_TERMINAL, type CommandBody, type WorkOrder } from "@opendots/contracts";
import { z } from "zod";
import { recoveryPending } from "../console/order-summary.ts";
import { remoteSteps } from "./steps.ts";

type Amendment = Extract<Extract<CommandBody, { type: "work_order.control" }>["payload"], { action: "revise" }>;

// Both remote surfaces submit a full replacement. Positional rules must never
// disappear because a form omitted a field or a task happened to have no steps.
export const RemoteStructure = z.strictObject({
  description: z.string().trim().min(1).max(4000),
  steps: z.array(ManagedStep).max(16),
  criteria: z.array(z.string().trim().min(1).max(600)).min(1).max(12),
  criterionRules: z.array(z.strictObject({ checkName: z.string().trim().min(1).max(256).optional(),
    applicableWhen: z.string().trim().min(1).max(500).optional() })).max(12),
}).refine(d => d.criteria.length === d.criterionRules.length, "每项验收都需对应规则")
  .refine(d => d.steps.every((s, i) => new Set(s.dependsOn).size === s.dependsOn.length &&
    s.dependsOn.every(n => n < i)), "依赖只能指向前面的步骤且不能重复");
export type RemoteStructure = z.infer<typeof RemoteStructure>;

export function remoteStructurePayload(w: WorkOrder, input: unknown): Amendment | null {
  const draft = RemoteStructure.safeParse(input);
  if (!draft.success || !canRemoteAmend(w) || !w.managed?.paused) return null;
  const parsed = OrderControl.safeParse({ workOrderId: w.id, revision: w.managed.revision,
    action: "revise", ...draft.data });
  return parsed.success && parsed.data.action === "revise" ? parsed.data : null;
}

// Text templates are shared with the private-chat wizard. A literal dash clears
// an optional rule; preserving the old rules is an explicit separate choice.
export function structureSteps(text: string): RemoteStructure["steps"] | null {
  if (text.trim() === "无") return [];
  const rows = text.trim().split(/\r?\n/u).map(line => line.split("|").map(s => s.trim()));
  if (rows.some(row => row.length !== 3 || !["执行", "审查"].includes(row[0]!) ||
      !row[1] || !/^(?:-|[1-9]\d*(?:\s*,\s*[1-9]\d*)*)$/.test(row[2]!))) return null;
  const steps = rows.map(([kind, title, deps]) => ({ title: title!, kind: kind === "审查" ? "review" as const : "execute" as const,
    dependsOn: deps === "-" ? [] : deps!.split(",").map(n => Number(n.trim()) - 1) }));
  return steps.length <= 16 && steps.every((s, i) => ManagedStep.safeParse(s).success &&
    new Set(s.dependsOn).size === s.dependsOn.length && s.dependsOn.every(n => n < i)) ? steps : null;
}

export function structureCriteria(text: string): Pick<RemoteStructure, "criteria" | "criterionRules"> | null {
  const rows = text.trim().split(/\r?\n/u).map(line => line.split("|").map(s => s.trim()));
  if (rows.some(row => row.length !== 3 || row.some(s => !s))) return null;
  const result = { criteria: rows.map(row => row[0]!), criterionRules: rows.map(row => ({
    ...(row[1] !== "-" && { checkName: row[1] }), ...(row[2] !== "-" && { applicableWhen: row[2] }),
  })) };
  return RemoteStructure.safeParse({ description: "模板", steps: [], ...result }).success ? result : null;
}

export function proposalQuestions(proposal: { questions: string[]; items: { questions?: string[] }[] }): string[] {
  return [...new Set([...proposal.questions, ...proposal.items.flatMap(item => item.questions ?? [])])];
}

// Description-only revisions retain every check, condition, step and dependency.
// Each caller still owns identity/resource guards and fresh command-bus checks.
export function canRemoteAmend(w: WorkOrder): boolean {
  return !!w.managed && !WORK_ORDER_TERMINAL.includes(w.status) && !w.managed.supersededBy &&
    !recoveryPending(w) && w.managed.history.length < 50 && remoteSteps(w) !== null;
}

export function remoteAmendPayload(w: WorkOrder, description: string): Amendment | null {
  if (!canRemoteAmend(w) || !w.managed?.paused || description.trim() === w.description.trim()) return null;
  const steps = remoteSteps(w);
  if (!steps) return null;
  const parsed = OrderControl.safeParse({
    workOrderId: w.id, revision: w.managed.revision, action: "revise", description,
    criteria: w.managed.criteria.map(c => c.title),
    // Preserve position, including duplicate titles with different rules.
    criterionRules: w.managed.criteria.map(c => ({ ...c.rule })),
    ...(steps.length ? { steps } : {}),
  });
  return parsed.success && parsed.data.action === "revise" ? parsed.data : null;
}
