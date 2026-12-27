// SPDX-License-Identifier: GPL-3.0-or-later
import type { Request, WorkOrder } from "@opendots/contracts";
import type { StateView, WorkOrderCostParts } from "@opendots/core";

/** The rules need no title, plan, managed context or other task body. */
export type WatchdogOrder = Pick<WorkOrder, "id" | "status" | "origin" | "deadline" | "deadlineWarned" |
  "unacceptedWarned" | "createdAt" | "updatedAt" | "budget">;
export type WatchdogRequest = Pick<Request, "id" | "createdAt" | "isBlocking">;
export interface WatchdogStore {
  watchdogWorkOrders(options?: { afterId?: string; throughId?: string; limit?: number }): WatchdogOrder[];
  watchdogWorkOrderLastId(): string | null;
  watchdogWorkOrderCosts(ids: readonly string[]): Map<string, WorkOrderCostParts>;
  watchdogPendingRequests(kind: "agent_approval" | "agent_question", createdThrough: string): WatchdogRequest[];
}
/** Memory hosts retain the original pure StateView fallback. */
export type WatchdogView = Pick<StateView, "find" | "get" | "sum"> & Partial<WatchdogStore>;
