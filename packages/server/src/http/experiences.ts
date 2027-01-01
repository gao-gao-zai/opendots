// SPDX-License-Identifier: GPL-3.0-or-later
import { ExperienceAddress, ExperienceDecision, ExperiencePreviewRequest, ExperienceSourceDelete } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { clientOf, readSessionToken, verifyWebSession } from "./auth.ts";
import { API_PREFIX, checkGivenCommandId, commandIdOf, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { badRequest, HttpError } from "./errors.ts";

/** Separate local-owner capability. Ordinary API tokens cannot read, preview or manage experience. */
export function registerExperiences(app: Hono, deps: HttpAppDeps) {
  const endpoint = API_PREFIX + "/dots/:id/experiences";
  function owner(c: Context) {
    c.header("Cache-Control", "no-store");
    if (clientOf(c)) throw new HttpError("web_only", "长期经验仅限本人主控网页。");
    const token = readSessionToken(c.req.header("cookie"));
    if (!token || !verifyWebSession(deps.sessions, deps.clock, token) || (deps.gate?.() ?? "open") !== "open")
      throw new HttpError("forbidden", "请先在主控完成本人验证并解锁。");
    if (!deps.experiences) throw new HttpError("maintenance", "长期经验当前未启用。");
    return deps.experiences;
  }
  app.get(endpoint, c => {
    const service = owner(c);
    const address = ExperienceAddress.safeParse({ sessionId: c.req.query("sessionId") || null, contextGeneration: Number(c.req.query("contextGeneration")) });
    if (!address.success) throw badRequest("请核对当前对话和版本。");
    return c.json(service.list(c.req.param("id")!, address.data));
  });
  app.post(endpoint + "/preview", async c => {
    const service = owner(c), request = ExperiencePreviewRequest.safeParse(await readJsonObject(c));
    if (!request.success) throw badRequest("请核对来源陈述、内容和保存范围。");
    return c.json(service.preview(c.req.param("id")!, request.data));
  });
  app.post(endpoint + "/:experienceId/decide", async c => {
    const service = owner(c), body = await readJsonObject(c);
    const commandId = commandIdOf(body, c.req.header("idempotency-key"));
    checkGivenCommandId(commandId, false);
    const decision = ExperienceDecision.safeParse({ ...body, commandId });
    if (!decision.success) throw badRequest("请核对经验版本和本次决定。");
    return c.json(service.decide(c.req.param("id")!, c.req.param("experienceId")!, decision.data));
  });
  app.post(endpoint + "/sources/:sourceId/delete", async c => {
    const service = owner(c), body = await readJsonObject(c);
    const commandId = commandIdOf(body, c.req.header("idempotency-key"));
    checkGivenCommandId(commandId, false);
    const request = ExperienceSourceDelete.safeParse({ ...body, commandId });
    if (!request.success) throw badRequest("请核对来源版本。");
    return c.json(service.deleteSource(c.req.param("id")!, c.req.param("sourceId")!, request.data.address, request.data.version, commandId));
  });
}
