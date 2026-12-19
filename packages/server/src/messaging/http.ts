// SPDX-License-Identifier: GPL-3.0-or-later
import { BotChange, BotPlatform } from "@opendots/contracts";
import type { Hono } from "hono";
import type { HttpAppDeps } from "../http/deps.ts";
import { API_PREFIX, readJsonObject } from "../http/commands.ts";
import { clientOf, readSessionToken, verifyWebSession } from "../http/auth.ts";
import { badRequest, HttpError } from "../http/errors.ts";
import type { Context } from "hono";

export function registerMessaging(app: Hono, deps: HttpAppDeps) {
  const path = API_PREFIX + "/private-bots/:platform";
  const bot = (c: Context) => {
    if (clientOf(c)) throw new HttpError("web_only", "需要已配对的主控网页");
    const p = BotPlatform.safeParse(c.req.param("platform"));
    if (!p.success || !deps.messaging) throw new HttpError("not_found", "没有这个机器人");
    if (deps.gate?.() !== "open") throw new HttpError("maintenance", "请先解锁主控");
    return deps.messaging.get(p.data);
  };
  app.get(path, c => c.json(bot(c).view()));
  app.post(path, async c => {
    const change = BotChange.safeParse(await readJsonObject(c));
    if (!change.success) throw badRequest("请检查编号、凭据、默认 Dot 和披露确认");
    const token = readSessionToken(c.req.header("cookie"));
    const session = () => !c.req.raw.signal.aborted && verifyWebSession(deps.sessions, deps.clock, token);
    return c.json(await bot(c).change(change.data, session));
  });
}
