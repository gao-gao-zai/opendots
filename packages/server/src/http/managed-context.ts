// SPDX-License-Identifier: GPL-3.0-or-later
import { ManagedAddress, ManagedMemoryAction } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { clientOf } from "./auth.ts";
import { API_PREFIX, checkGivenCommandId, commandIdOf, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { badRequest, HttpError } from "./errors.ts";

export function registerManagedContext(app: Hono, deps: HttpAppDeps): void {
  const path = API_PREFIX + "/dots/:id/managed-context";
  function owner(c: Context) {
    c.header("Cache-Control", "no-store");
    if (clientOf(c) || (deps.gate && deps.gate() !== "open")) throw new HttpError("forbidden", "受管会话仅限已解锁的本人网页");
    if (!deps.managedContexts) throw new HttpError("invalid_state", "未启用受管会话");
    return deps.managedContexts;
  }
  app.get(path, c => {
    const contexts = owner(c);
    const address = ManagedAddress.safeParse({ workOrderId: c.req.query("workOrderId"), revision: Number(c.req.query("revision")) });
    if (!address.success) throw badRequest("需要受管单编号和修订号");
    const memory = c.req.query("history");
    if (memory) return c.json(contexts.history(c.req.param("id")!, { ...address.data, sessionId: c.req.query("sessionId") }, memory));
    return c.json(contexts.read(c.req.param("id")!, address.data, c.req.query("q")));
  });
  app.post(path, async c => {
    const body = await readJsonObject(c);
    const contexts = owner(c);
    if ("audience" in body) throw badRequest("网页不能指定其他受众");
    const commandId = commandIdOf(body, c.req.header("idempotency-key"));
    checkGivenCommandId(commandId, false);
    const address = ManagedAddress.safeParse({ workOrderId: body.workOrderId, revision: body.revision, sessionId: body.sessionId });
    const action = ManagedMemoryAction.safeParse(body.action);
    if (!address.success || !action.success) throw badRequest("请核对受管单、修订和记忆操作");
    const result = contexts.change(c.req.param("id")!, address.data, commandId, action.data);
    return c.json({ commandId, sequence: deps.store.lastSequence(), result });
  });
}
