// SPDX-License-Identifier: GPL-3.0-or-later
import type { Agent, Request, WorkOrder } from "@opendots/contracts";
import type { StateView, WorkOrderCostParts } from "@opendots/core";

/** The rules need no title, plan, managed context or other task body. */
export type WatchdogOrder = Pick<WorkOrder, "id" | "status" | "origin" | "deadline" | "deadlineWarned" |
  "unacceptedWarned" | "createdAt" | "updatedAt" | "budget">;
export type WatchdogRequest = Pick<Request, "id" | "createdAt" | "isBlocking">;
export type WatchdogPageOptions = { afterId?: string; throughId: string; limit: number };
/** Physical-key cursor advances over non-candidates too, bounding sparse scans. */
export interface WatchdogPage<T> { items: T[]; afterId: string | undefined; done: boolean }
export type WatchdogAgent = Pick<Agent, "id" | "status" | "dotId" | "version" | "updatedAt" | "lastActivityAt" |
  "stopping" | "finishing" | "sessionLoaded" | "idleSince" | "runningSince"> & { patrolManaged: boolean };
export interface WatchdogStore {
  watchdogScanLastId(collection: "agents" | "requests"): string | null;
  watchdogAgentPage(statuses: readonly Agent["status"][], options: WatchdogPageOptions, dotId?: string): WatchdogPage<WatchdogAgent>;
  watchdogRequestPage(kind: "agent_approval" | "agent_question", createdThrough: string, options: WatchdogPageOptions): WatchdogPage<WatchdogRequest>;
  watchdogWorkOrders(options?: { afterId?: string; throughId?: string; limit?: number }): WatchdogOrder[];
  watchdogWorkOrderLastId(): string | null;
  watchdogWorkOrderCosts(ids: readonly string[]): Map<string, WorkOrderCostParts>;
  watchdogPendingRequests(kind: "agent_approval" | "agent_question", createdThrough: string): WatchdogRequest[];
}
/** Memory hosts retain the original pure StateView fallback. */
export type WatchdogView = Pick<StateView, "find" | "get" | "sum"> & Partial<WatchdogStore>;
