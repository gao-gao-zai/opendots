// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { AgentDraft, ConfigChange, ImportChange, ReceiveDraft, type DraftDestination } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { clientOf, readSessionToken, sessionHashOf } from "../http/auth.ts";
import { API_PREFIX, readJsonObject } from "../http/commands.ts";
import type { HttpAppDeps } from "../http/deps.ts";
import { createRedactor } from "../secrets/redact.ts";
import { badRequest, HttpError } from "../http/errors.ts";

export function registerConfigChanges(app: Hono, deps: HttpAppDeps) {
  const path = API_PREFIX + "/config-changes";
  const local = (c: Context) => {
    const token = readSessionToken(c.req.header("cookie"));
    if (clientOf(c) || !token) throw new HttpError("web_only", "需要已配对的主控网页");
    if (!deps.configChanges) throw new HttpError("not_found", "当前主控不支持配置提议");
    if (deps.gate?.() !== "open") throw new HttpError("maintenance", "请先解锁主控");
    return { service: deps.configChanges, owner: sessionHashOf(token) };
  };
  // The requesting client never sees local values, validation against stored objects, or the approval outcome.
  type Window = { id: string; owner: string; tokenId: string; destination: DraftDestination; expires: number; draft?: AgentDraft };
  const windows = new Map<string, Window>();
  const unavailable = () => new HttpError("forbidden", "没有匹配的接收授权或授权已失效");
  const eligible = (tokenId: string) => {
    const client = deps.apiTokens?.byId(tokenId);
    return client && client.scope !== "read";
  };
  const prune = () => {
    for (const [id, w] of windows)
      if (w.expires <= deps.clock.nowMs() || !deps.configChanges?.canReceive(w.owner) || !eligible(w.tokenId)) windows.delete(id);
  };
  function deliver(tokenId: string, raw: unknown) {
    const result = AgentDraft.safeParse(raw);
    if (!result.success) throw badRequest("仅接受一项非敏感配置方案");
    prune();
    const w = windows.get(tokenId);
    const destination = "platform" in result.data ? result.data.platform : "settings";
    if (!w || w.draft || w.destination !== destination) throw unavailable();
    w.draft = result.data;
  }
  app.post(API_PREFIX + "/config-drafts", async c => {
    const client = clientOf(c);
    if (!client || client.scope === "read") throw unavailable();
    deliver(client.tokenId, await readJsonObject(c));
    return c.json({ received: true });
  });
  app.post(path + "/receive", async c => {
    const { owner, service } = local(c);
    const input = ReceiveDraft.safeParse(await readJsonObject(c));
    if (!input.success) throw badRequest("请核对客户端和接收范围");
    const data = input.data;
    prune();
    if (!service.canReceive(owner)) throw unavailable();
    if (data.action === "open") {
      if (!eligible(data.tokenId)) throw unavailable();
      const existing = windows.get(data.tokenId);
      if (existing?.owner === owner && existing.destination === data.destination)
        return c.json({ id: existing.id, expires: existing.expires });
      if (existing) throw new HttpError("conflict", "该客户端已有接收窗口，请先取回、取消或等待过期");
      const expires = deps.clock.nowMs() + 180_000;
      const id = randomUUID();
      windows.set(data.tokenId, { id, owner, tokenId: data.tokenId, destination: data.destination, expires });
      return c.json({ id, expires });
    }
    const w = [...windows.values()].find(item => item.id === data.id && item.owner === owner);
    if (!w) throw unavailable();
    if (data.action === "cancel" || w.draft) windows.delete(w.tokenId);
    if (data.action === "cancel") return c.json({ cancelled: true });
    if (w.draft && createRedactor(deps.vault.values()).value(w.draft) !== w.draft)
      throw badRequest("检测到敏感内容，方案已丢弃");
    return c.json({ id: w.id, expires: w.expires, draft: w.draft });
  });
  app.post(path + "/import", async c => {
    const { owner, service } = local(c);
    const input = ImportChange.safeParse(await readJsonObject(c));
    if (!input.success) throw badRequest("请核对配置字段、目标、取值和确认信息");
    return c.json(await service.imports.change(input.data, owner, () => !c.req.raw.signal.aborted));
  });
  app.get(path, c => {
    const { service, owner } = local(c);
    return c.json(service.view(owner));
  });
  app.get(path + "/:id", c => {
    const { service, owner } = local(c);
    const id = c.req.param("id");
    if (!id || id.length > 64) throw badRequest("请核对操作编号");
    return c.json(service.operation(id, owner));
  });
  app.post(path, async c => {
    const input = ConfigChange.safeParse(await readJsonObject(c));
    if (!input.success) throw badRequest("请核对操作、目标版本和确认信息");
    const { service, owner } = local(c);
    await service.change(input.data, owner, () => !c.req.raw.signal.aborted);
    return c.json(service.view(owner));
  });
  return deliver;
}
