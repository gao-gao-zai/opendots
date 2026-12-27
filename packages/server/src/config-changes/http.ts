// SPDX-License-Identifier: GPL-3.0-or-later
import { ConfigChange } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { clientOf, readSessionToken, sessionHashOf } from "../http/auth.ts";
import { API_PREFIX, readJsonObject } from "../http/commands.ts";
import type { HttpAppDeps } from "../http/deps.ts";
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
}
