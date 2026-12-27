// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkOrder } from "@opendots/contracts";

export interface WorkOrderSummary {
  id: string;
  title: string;
  dotId: string;
  status: WorkOrder["status"];
  updatedAt: string;
  managed: { goalId: string; goalTitle: string; revision: number };
  inboxGroup: string | null;
}
export interface WorkOrderSummaryQuery {
  purpose: "composer" | "inbox" | "config";
  owner?: string;
  dotId?: string;
  goalId?: string;
  q?: string;
  limit?: number;
  cursor?: string;
}
export interface WorkOrderSummaryPage {
  items: WorkOrderSummary[];
  total: number;
  nextCursor: string | null;
}

export const workOrderSummaryKey = (query: WorkOrderSummaryQuery) => ["workOrders", query, "summary"] as const;
export const goalWorkOrdersKey = (goalId: string) => ["workOrders", { goalId }, "goal"] as const;
