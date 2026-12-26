// SPDX-License-Identifier: GPL-3.0-or-later
import { OrderControl, WORK_ORDER_TERMINAL, type CommandBody, type WorkOrder } from "@opendots/contracts";
import { recoveryPending } from "../console/order-summary.ts";
import { remoteSteps } from "./steps.ts";

type Amendment = Extract<Extract<CommandBody, { type: "work_order.control" }>["payload"], { action: "revise" }>;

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
