// SPDX-License-Identifier: GPL-3.0-or-later
// 写接口（7.1、7.2）：按 COMMAND_ROUTES 把请求转成命令，交给命令队列。
import { COMMAND_ROUTES, Command, type CommandRoute } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";
import { apiErrorResponse, badRequest, normalizeCode, zodDetails } from "./errors.ts";

export const API_PREFIX = "/api/v1";

type Json = Record<string, unknown>;

/** 读 JSON 请求体；空请求体当作 {}。 */
export async function readJsonObject(c: Context): Promise<Json> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw badRequest("请求体不是合法的 JSON");
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw badRequest("请求体必须是 JSON 对象");
  return v as Json;
}

/** commandId 在请求体里，没有请求体的放在 Idempotency-Key 头里（7.1）。 */
export function commandIdOf(body: Json, header: string | undefined): string {
  const fromBody = body.commandId;
  if (fromBody !== undefined) {
    if (typeof fromBody !== "string" || fromBody.trim() === "") throw badRequest("commandId 必须是非空字符串");
    return fromBody;
  }
  if (header !== undefined && header.trim() !== "") return header.trim();
  throw badRequest("缺少 commandId（请求体的 commandId 或 Idempotency-Key 头）");
}

function stringArray(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw badRequest(`${field} 必须是字符串数组`);
  return v as string[];
}

/** 请求体去掉 commandId，合并路径参数和服务端补上的字段（后两者优先）。 */
export function basePayload(route: CommandRoute, body: Json, param: (name: string) => string | undefined): Json {
  const payload: Json = {};
  for (const [k, v] of Object.entries(body)) if (k !== "commandId") payload[k] = v;
  for (const [name, field] of Object.entries(route.params)) {
    const v = param(name);
    if (v !== undefined) payload[field] = v;
  }
  if (route.fixed) Object.assign(payload, route.fixed);
  return payload;
}

/** 校验失败时的路径去掉 body.payload 前缀，网页好对应到表单字段。 */
function trimPath(path: readonly PropertyKey[]): PropertyKey[] {
  return path[0] === "body" && path[1] === "payload" ? path.slice(2) : [...path];
}

export function registerCommandRoutes(app: Hono, deps: HttpAppDeps): void {
  for (const route of COMMAND_ROUTES) {
    app.on(route.method, API_PREFIX + route.path, async (c) => {
      const body = await readJsonObject(c);
      const commandId = commandIdOf(body, c.req.header("idempotency-key"));
      const purge = { rewrote: false };
      try {
        const payload = await payloadFor(route, body, commandId, c, deps, purge);
        const parsed = Command.safeParse({
          commandId,
          actor: "user",
          issuedAt: deps.clock.now(),
          body: { type: route.command, payload },
        });
        if (!parsed.success) {
          const issues = parsed.error.issues.map((i) => ({ ...i, path: trimPath(i.path) }));
          throw badRequest("请求参数不对", zodDetails(issues));
        }
        const outcome = await deps.sink.submit(parsed.data);
        if (outcome.status === "accepted") {
          return c.json({ commandId: outcome.commandId, sequence: outcome.sequence, result: outcome.result ?? null });
        }
        return apiErrorResponse(normalizeCode(outcome.code), outcome.message);
      } finally {
        // 这次请求改写过：命令提交完了（成没成都算），告诉 Dot 运行时别再等对应的 leak.purged。
        if (purge.rewrote) deps.purgeSettled?.(commandId);
      }
    });
  }
}

async function payloadFor(route: CommandRoute, body: Json, commandId: string, c: Context, deps: HttpAppDeps, purge: { rewrote: boolean }): Promise<Json> {
  const param = (name: string) => c.req.param(name) as string | undefined;
  switch (route.command) {
    case "secret.put": {
      // 先加密再提交；值不回显、不进错误信息（D-72、D-134）
      const value = body.value;
      if (typeof value !== "string" || value.length === 0) throw badRequest("value 必须是非空字符串");
      const name = param("name") ?? "";
      const { ciphertext, nonce } = deps.vault.encrypt(value);
      return { name, ciphertext, nonce };
    }
    case "secret.purge_leak": {
      const values = stringArray(body.values, "values");
      const secretNames = stringArray(body.secretNames, "secretNames");
      if (values.length === 0 && secretNames.length === 0) throw badRequest("values 和 secretNames 至少给一个");
      // 同一命令重试时不再改写一遍，命令队列会直接返回原结果。并发的重试由 purgeLeak 在排上队之后再查一次，
      // 不改写时返回 null。
      let report: unknown = null;
      if (deps.purgeLeak && deps.store.receipt(commandId) === null) {
        report = (await deps.purgeLeak(commandId, { values, secretNames })) ?? null;
        purge.rewrote = report !== null;
      }
      // 泄露的原值不放进命令（命令可能出现在日志里），只带个数
      const r = (report ?? {}) as Record<string, unknown>;
      return { values: [], secretNames, report: { ...r, valueCount: typeof r.valueCount === "number" ? r.valueCount : values.length } };
    }
    case "project.create": {
      const payload = basePayload(route, body, param);
      if (deps.probeProject && typeof payload.rootPath === "string" && payload.rootPath !== "") {
        const probed = await deps.probeProject(payload.rootPath);
        payload.isGitRepo = probed.isGitRepo;
        payload.defaultBranch = probed.defaultBranch;
      }
      return payload;
    }
    case "settings.update": {
      const payload = basePayload(route, body, param);
      // allowedDirs 这类要看本机路径的核对（m2-spec 4.6），决策函数做不了，提交之前在这里做。
      const problem = deps.checkSettingsPatch?.(payload.patch) ?? null;
      if (problem) throw badRequest(problem);
      return payload;
    }
    default:
      return basePayload(route, body, param);
  }
}
