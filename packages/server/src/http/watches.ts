// SPDX-License-Identifier: GPL-3.0-or-later
import type { Context, Hono } from "hono";
import { mutation } from "../watches/draft.ts";
import { clientOf, readSessionToken, sessionHashOf, verifyWebSession } from "./auth.ts";
import { API_PREFIX, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { badRequest, HttpError } from "./errors.ts";

export function registerWatches(app: Hono, deps: HttpAppDeps) {
  const path = API_PREFIX + "/watches";
  function owner(c: Context) {
    c.header("Cache-Control", "no-store");
    if (clientOf(c)) throw new HttpError("web_only", "持续关注仅限本人主控网页。");
    const token = readSessionToken(c.req.header("cookie"));
    if (!token || !verifyWebSession(deps.sessions, deps.clock, token) || (deps.gate?.() ?? "open") !== "open")
      throw new HttpError("forbidden", "请先解锁主控并验证本人身份。");
    if (!deps.watches) throw new HttpError("maintenance", "持续关注当前未启用。");
    return { watches: deps.watches, ownerId: sessionHashOf(token) };
  }
  app.get(path, c => c.json(owner(c).watches.list(c.req.query("dotId"))));
  app.post(path, async c => {
    const request = mutation.safeParse(await readJsonObject(c));
    const { watches, ownerId } = owner(c);
    if (!request.success) throw badRequest("请核对关注条件、版本和操作编号。");
    return c.json(watches.submit(ownerId, request.data));
  });
}
