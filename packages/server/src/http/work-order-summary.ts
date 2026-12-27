// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { WorkOrderStatus, type WorkOrder } from "@opendots/contracts";
import type { Context } from "hono";
import type { Where } from "@opendots/core";
import { badRequest } from "./errors.ts";

const noControl = (value: string) => !Array.from(value).some(character =>
  character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const id = z.string().trim().min(1).max(200).refine(noControl);

export const SummaryResponse = z.strictObject({
  items: z.array(z.strictObject({
    id: z.string(), title: z.string(), dotId: z.string(), status: WorkOrderStatus, updatedAt: z.string(),
    managed: z.strictObject({ goalId: z.string(), goalTitle: z.string(), revision: z.int() }),
    inboxGroup: z.string().nullable(),
  })).max(100),
  total: z.int(),
  nextCursor: z.string().nullable(),
});
const query = z.strictObject({
  purpose: z.enum(["composer", "inbox", "config"]).default("composer"),
  owner: id.optional(),
  goalId: id.optional(),
  q: z.string().trim().max(256).refine(noControl).default(""),
  limit: z.coerce.number().int().min(1).max(100).default(40),
  cursor: z.string().min(1).max(4000).optional(),
});

export function summaryRequest(c: Context, where: Where<WorkOrder>) {
  const parsed = query.safeParse({
    purpose: c.req.query("purpose"), owner: c.req.query("owner"), goalId: c.req.query("goalId"),
    q: c.req.query("q"), limit: c.req.query("limit"), cursor: c.req.query("cursor"),
  });
  if (!parsed.success) throw badRequest("请核对摘要用途、负责人、目标、搜索词与分页编号（每页1–100项）");
  return { ...parsed.data, where };
}

export function goalRequest(c: Context) {
  const parsed = id.safeParse(c.req.query("goalId"));
  if (!parsed.success) throw badRequest("请指定唯一目标编号");
  return parsed.data;
}
