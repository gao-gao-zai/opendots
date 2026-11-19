// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录（m5-spec 第 10 节、11.1）：GET /api/v1/data-dir，POST /api/v1/data-dir/check、/relocate、/relocate/cancel、/confirm-move、
// /previous/:moveId/delete。关口不挡这些（http/gate.ts），各自按状态检查（runtime/data-dir/service.ts）：
// - GET、check 什么时候都能用（只读）；
// - relocate 要关口是 open；cancel 只在复制、核对的时候；
// - confirm-move 只在关口是 confirm_move（这个目录可能是复制来的）时；
// - 删旧目录要关口是 open（最后要提交 data_dir.record）。
// 都是 web 档（auth.ts 的 WEB_ONLY_PREFIXES）：令牌一律 403。
import type { Hono } from "hono";
import { DataDirError, type DataDirService } from "../runtime/data-dir/service.ts";
import { API_PREFIX, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { badRequest, HttpError } from "./errors.ts";

const P = `${API_PREFIX}/data-dir`;

function service(deps: HttpAppDeps): DataDirService {
  if (!deps.dataDir) throw new HttpError("not_found", "这个服务没有接上数据目录");
  return deps.dataDir;
}

/** 服务的错误转成 HTTP 的。 */
async function run<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DataDirError) throw new HttpError(e.code, e.message, e.details);
    throw e;
  }
}

function stringField(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  if (typeof v !== "string" || v.trim() === "") throw badRequest(`${name} 必须是非空字符串`);
  return v;
}

export function registerDataDirRoutes(app: Hono, deps: HttpAppDeps): void {
  app.get(P, async (c) => c.json(await run(() => service(deps).view())));

  app.post(`${P}/check`, async (c) => {
    const svc = service(deps);
    const target = stringField(await readJsonObject(c), "target");
    return c.json(await run(() => svc.check(target)));
  });

  app.post(`${P}/relocate`, async (c) => {
    const svc = service(deps);
    const b = await readJsonObject(c);
    const target = stringField(b, "target");
    const acc = b.acceptWarnings ?? [];
    if (!Array.isArray(acc) || acc.some((x) => typeof x !== "string")) throw badRequest("acceptWarnings 必须是字符串数组（警告的 code）");
    const r = await run(() => svc.startRelocation({ target, acceptWarnings: acc as string[] }));
    return c.json(r, 202);
  });

  app.post(`${P}/relocate/cancel`, async (c) => {
    const svc = service(deps);
    await run(() => svc.cancel());
    return c.json({ cancelling: true });
  });

  app.post(`${P}/confirm-move`, async (c) => {
    const svc = service(deps);
    const moved = (await readJsonObject(c)).moved;
    if (typeof moved !== "boolean") throw badRequest("moved 必须是 true 或 false");
    return c.json(await run(() => svc.confirmMove(moved)));
  });

  app.post(`${P}/previous/:moveId/delete`, async (c) => {
    const svc = service(deps);
    const moveId = c.req.param("moveId");
    return c.json(await run(() => svc.deletePrevious(moveId)));
  });
}
