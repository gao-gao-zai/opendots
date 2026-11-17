// SPDX-License-Identifier: GPL-3.0-or-later
// 写接口（7.1、7.2）：按 COMMAND_ROUTES 把请求转成命令，交给命令队列。
import { COMMAND_ROUTES, Command, PROFILE_SCOPE, type CommandRoute } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { cleanText, SECRET_PLACEHOLDER } from "../info/scan.ts";
import { createRedactor } from "../secrets/redact.ts";
import type { HttpAppDeps } from "./deps.ts";
import { RUNTIME_COMMAND_ROUTES } from "./runtimes.ts";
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

/** 所有写接口：contracts 的路由表，加上外部智能体条目的（m4-spec 11.1，见 runtimes.ts）。 */
export const ALL_COMMAND_ROUTES: readonly CommandRoute[] = [...COMMAND_ROUTES, ...RUNTIME_COMMAND_ROUTES];

export function registerCommandRoutes(app: Hono, deps: HttpAppDeps): void {
  for (const route of ALL_COMMAND_ROUTES) {
    app.on(route.method, API_PREFIX + route.path, async (c) => {
      const body = await readJsonObject(c);
      const commandId = commandIdOf(body, c.req.header("idempotency-key"));
      const purge = { rewrote: false };
      try {
        const payload = await payloadFor(route, body, commandId, c, deps, purge);
        const cleaned = MEMORY_TEXT_FIELDS[route.command] ? cleanMemoryText(payload, MEMORY_TEXT_FIELDS[route.command]!, deps) : null;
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
          const result = outcome.result ?? null;
          return c.json({ commandId: outcome.commandId, sequence: outcome.sequence, result: cleaned ? withHidden(result, cleaned.hidden) : result });
        }
        const code = normalizeCode(outcome.code);
        const conflict = code === "conflict" ? memoryConflict(deps, route.command, payload) : null;
        return conflict ? apiErrorResponse(code, conflict.message, { currentRev: conflict.currentRev }) : apiErrorResponse(code, outcome.message);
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
    case "memory.update":
    case "memory.delete":
    case "memory.revert":
    case "user_profile.update": {
      // 你在网页上改，一律带打开时看到的版本（m3-spec 3.6、5.3），免得覆盖 Dot 刚写的内容
      const payload = basePayload(route, body, param);
      if (payload.baseRev === undefined || payload.baseRev === null) throw badRequest("要带 baseRev（打开时看到的版本）");
      return payload;
    }
    default:
      return basePayload(route, body, param);
  }
}

/**
 * 记忆和档案的文字入库前过一遍 cleanText（m3-spec 3.7）：已知密钥值换成占位符，PEM 块和常见令牌格式换成
 * "[已隐去：疑似密钥]"。记忆会进系统提示词，理由会进 git 提交说明。
 */
const MEMORY_TEXT_FIELDS: Partial<Record<CommandRoute["command"], readonly string[]>> = {
  "memory.create": ["title", "description", "body", "reason"],
  "memory.update": ["title", "description", "body", "reason"],
  "memory.delete": ["reason"],
  "memory.revert": ["reason"],
  "user_profile.update": ["body", "reason"],
};

/** 文字里有几处占位符（已知密钥的 ‹secret:名字› 和疑似密钥的那句）。 */
function placeholderCount(s: string): number {
  return s.split(SECRET_PLACEHOLDER).length - 1 + (s.split("‹secret:").length - 1);
}

/** 原地清理 payload 里的文字字段，返回一共换了几处。 */
export function cleanMemoryText(payload: Json, fields: readonly string[], deps: Pick<HttpAppDeps, "vault">): { hidden: number } {
  const redact = createRedactor(deps.vault.values()).text;
  let hidden = 0;
  for (const f of fields) {
    const v = payload[f];
    if (typeof v !== "string" || v === "") continue;
    const out = cleanText(redact, v);
    if (out !== v) {
      hidden += Math.max(0, placeholderCount(out) - placeholderCount(v));
      payload[f] = out;
    }
  }
  return { hidden };
}

/** 返回的 result 里加上换了几处（secretsHidden），网页据此提示。 */
function withHidden(result: unknown, hidden: number): unknown {
  if (result !== null && typeof result === "object" && !Array.isArray(result)) return { ...(result as Json), secretsHidden: hidden };
  return { value: result, secretsHidden: hidden };
}

/** 冲突时这条记忆（或档案）现在的版本；不是这几条命令时返回 null。 */
function currentRevOf(deps: Pick<HttpAppDeps, "store">, command: CommandRoute["command"], payload: Json): { rev: number; profile: boolean } | null {
  const { store } = deps;
  const profileRev = () => ({ rev: store.get("userProfile", PROFILE_SCOPE)?.rev ?? 0, profile: true });
  switch (command) {
    case "memory.update":
    case "memory.delete": {
      const m = typeof payload.memoryId === "string" ? store.get("memories", payload.memoryId) : null;
      return m ? { rev: m.rev, profile: false } : null;
    }
    case "memory.revert": {
      const w = typeof payload.writeId === "string" ? store.get("memoryWrites", payload.writeId) : null;
      if (!w) return null;
      if (w.scope === PROFILE_SCOPE) return profileRev();
      const m = w.memoryId ? store.get("memories", w.memoryId) : null;
      return m ? { rev: m.rev, profile: false } : null;
    }
    case "user_profile.update":
      return profileRev();
    default:
      return null;
  }
}

/**
 * 版本对不上的 409 用 m3-spec 3.6 的说法："这条记忆已经被改过（现在是第 N 版），请重新加载"，details 带 currentRev。
 * 版本其实对得上（别的原因的冲突，比如标题重名）时不改，照决策函数的说法。
 */
export function memoryConflict(
  deps: Pick<HttpAppDeps, "store">,
  command: CommandRoute["command"],
  payload: Json,
): { message: string; currentRev: number } | null {
  if (typeof payload.baseRev !== "number") return null;
  const cur = currentRevOf(deps, command, payload);
  if (cur === null || cur.rev === payload.baseRev) return null;
  const what = cur.profile ? "用户档案" : "这条记忆";
  return { message: `${what}已经被改过（现在是第 ${cur.rev} 版），请重新加载`, currentRev: cur.rev };
}
