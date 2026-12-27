// SPDX-License-Identifier: GPL-3.0-or-later
import { TABLES, type TableSpec } from "./tables.ts";

/** Deliberately closed mapping: these reads never fall back to body JSON. */
export const ORDER_READ_SPEC: TableSpec = {
  ...TABLES.workOrders,
  table: "all_order_summaries", from: "all_order_summaries t", payload: false,
  fields: {
    id: "t.work_order_id", dotId: "t.dot_id", issuerDotId: "t.issuer_dot_id", origin: "t.origin",
    status: "t.status", createdAt: "t.created_at", updatedAt: "t.updated_at", title: "t.title",
    "managed.goalId": "t.goal_id", "managed.revision": "t.revision",
  },
};
