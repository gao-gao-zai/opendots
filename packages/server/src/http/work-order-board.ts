// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import type { Context } from "hono";
import type { WorkOrder } from "@opendots/contracts";
import type { Where } from "@opendots/core";
import { badRequest } from "./errors.ts";

const query = z.strictObject({
  tab: z.enum(["all", "submitted", "working", "input_required", "done"]).default("all"),
  closed: z.enum(["1d", "7d", "30d", "all"]).default("7d"),
  q: z.string().trim().max(256).refine(value => !Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)).default(""),
  limit: z.coerce.number().int().min(1).max(100).default(40),
  cursor: z.string().min(1).max(4000).optional(),
});
export function workOrderBoardRequest(c: Context, where: Where<WorkOrder>, now: string) {
  const parsed = query.safeParse({ tab: c.req.query("tab"), closed: c.req.query("closed"), q: c.req.query("q"),
    limit: c.req.query("limit"), cursor: c.req.query("cursor") });
  if (!parsed.success) throw badRequest("请核对看板栏目、结束时间、搜索词或分页编号（每页 1–100 项）");
  const { q: search, ...options } = parsed.data;
  return { ...options, search, where, now };
}
