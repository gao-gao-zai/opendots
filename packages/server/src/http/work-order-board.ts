// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import type { Context } from "hono";
import { WorkOrderStatus, type WorkOrder } from "@opendots/contracts";
import type { Where } from "@opendots/core";
import { badRequest } from "./errors.ts";

export const boardTabs = ["all", "submitted", "working", "input_required", "done"] as const;
export const boardPeriods = ["1d", "7d", "30d", "all"] as const;

// The public schema describes the bounded projection, never the full WorkOrder.
export const BoardResponse = z.strictObject({
  items: z.array(z.strictObject({
    id: z.string(), number: z.int().positive().optional(), title: z.string(), dotId: z.string(), status: WorkOrderStatus,
    createdAt: z.string(), updatedAt: z.string(), deadline: z.string().nullable(), closedAt: z.string().nullable(),
    origin: z.string(), issuerDotId: z.string().nullable(), stall: z.strictObject({ count: z.number(), level: z.number() }),
    managed: z.strictObject({ goalTitle: z.string(), paused: z.boolean() }).nullable(),
    progress: z.strictObject({ done: z.int(), total: z.int(), kind: z.enum(["criteria", "plan"]) }),
  })).max(100),
  counts: z.strictObject({ all: z.int(), submitted: z.int(), working: z.int(), input_required: z.int(), done: z.int() }),
  openByDot: z.record(z.string(), z.int().nonnegative()).optional(),
  total: z.int(), asOf: z.string(), nextCursor: z.string().nullable(),
});
const query = z.strictObject({
  sort: z.enum(["board", "activity", "id"]).optional(),
  history: z.literal("1").optional(),
  ids: z.string().max(20100).optional().refine(value => value === undefined || (value.split(",").length <= 100 && value.split(",").every(id => id.length >= 1 && id.length <= 200 && !Array.from(id).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)))),
  tab: z.enum(boardTabs).default("all"),
  closed: z.enum(boardPeriods).default("7d"),
  q: z.string().trim().max(256).refine(value => !Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)).default(""),
  limit: z.coerce.number().int().min(1).max(100).default(40),
  cursor: z.string().min(1).max(4000).optional(),
});
export function workOrderBoardRequest(c: Context, where: Where<WorkOrder>, now: string) {
  const parsed = query.safeParse({ history: c.req.query("history"), ids: c.req.query("ids"), sort: c.req.query("sort"), tab: c.req.query("tab"), closed: c.req.query("closed"), q: c.req.query("q"),
    limit: c.req.query("limit"), cursor: c.req.query("cursor") });
  if (!parsed.success) throw badRequest("请核对看板栏目、结束时间、搜索词或分页编号（每页 1–100 项）");
  const { q: search, ids, history, ...options } = parsed.data;
  return { ...options, includeSuperseded: history === "1", search, where: { ...where, ...(ids && { id: ids.split(",") }) }, now };
}
