// SPDX-License-Identifier: GPL-3.0-or-later
import { ManagedAddress, ManagedMemoryAction, MemoryShareDraft } from "@opendots/contracts";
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
  const archive = API_PREFIX + "/managed-memories";
  app.get(archive, c => {
    const contexts = owner(c);
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw badRequest("请核对页码");
    return c.json(contexts.ownerPage(c.req.query("dotId"), c.req.query("q") ?? "", offset));
  });
  app.get(archive + "/:memory/history", c => c.json(owner(c).ownerHistory(c.req.param("memory")!)));
  app.post(archive + "/:memory/delete", async c => {
    const body = await readJsonObject(c);
    const contexts = owner(c);
    const commandId = commandIdOf(body, c.req.header("idempotency-key"));
    checkGivenCommandId(commandId, false);
    if (typeof body.version !== "number" || !Number.isSafeInteger(body.version) || body.version < 1) throw badRequest("需要记忆版本");
    const result = contexts.ownerDelete(c.req.param("memory")!, body.version, commandId);
    return c.json({ commandId, sequence: deps.store.lastSequence(), result });
  });
  app.post(path + "/preview", async c => {
    const body = await readJsonObject(c);
    const contexts = owner(c);
    const address = ManagedAddress.safeParse(body.address);
    const draft = MemoryShareDraft.safeParse(body.draft);
    if (!address.success || !address.data.sessionId || address.data.audience || !draft.success)
      throw badRequest("需要当前会话、受众和来源版本");
    return c.json(contexts.preview(c.req.param("id")!, address.data, draft.data));
  });
  app.get(path, c => {
    const contexts = owner(c);
    const address = ManagedAddress.safeParse({
      workOrderId: c.req.query("workOrderId"), revision: Number(c.req.query("revision")), sessionId: c.req.query("sessionId"),
    });
    if (!address.success) throw badRequest("需要受管单编号和修订号");
    const memory = c.req.query("history");
    if (memory) return c.json(contexts.history(c.req.param("id")!, address.data, memory));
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
