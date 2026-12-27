// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkOrderStatus } from "@opendots/contracts";
import type { WorkOrderListFilter } from "./keys.ts";

export type WorkOrderBoardTab = "all" | "submitted" | "working" | "input_required" | "done";
export interface WorkOrderBoardRow {
  id: string; number?: number; title: string; dotId: string; status: WorkOrderStatus; createdAt: string; updatedAt: string;
  deadline: string | null; closedAt: string | null; origin: string; issuerDotId: string | null;
  stall: { count: number; level: number };
  managed: { goalTitle: string; paused: boolean } | null;
  progress: { done: number; total: number; kind: "criteria" | "plan" };
}
export interface WorkOrderBoardQuery extends WorkOrderListFilter {
  ids?: string; history?: "1"; sort?: "board" | "activity" | "id";
  tab: WorkOrderBoardTab; closed: "1d" | "7d" | "30d" | "all"; q: string; limit: number; cursor?: string;
}
export interface WorkOrderBoardPage {
  items: WorkOrderBoardRow[]; nextCursor: string | null; total: number;
  counts: Record<WorkOrderBoardTab, number>; openByDot?: Record<string, number>; asOf: string;
}
// Keep the common invalidation prefix, but never mix projections or cursor pages.
export const workOrderBoardKey = (query: WorkOrderBoardQuery) => ["workOrders", query, "board"] as const;
