// SPDX-License-Identifier: GPL-3.0-or-later
// 写接口（7.1、7.2）：按 COMMAND_ROUTES 把请求转成命令，交给命令队列。
import {
  CLIENT_COMMAND_ID_MAX,
  CODEX_RUNTIME_ID,
  COMMAND_ROUTES,
  Command,
  PLATFORM_COMMAND_ID_PREFIX,
  PROFILE_SCOPE,
  ids,
  type CommandOutcome,
  type CommandRoute,
} from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { cleanText, SECRET_PLACEHOLDER } from "../info/scan.ts";
import { createRedactor } from "../secrets/redact.ts";
import { clientOf, invalidTokenResponse, readSessionToken, sessionHashOf } from "./auth.ts";
import type { HttpAppDeps } from "./deps.ts";
import { RUNTIME_COMMAND_ROUTES } from "./runtimes.ts";
import { apiErrorResponse, badRequest, normalizeCode, zodDetails } from "./errors.ts";
import { normalizeSkillPackage } from "../../../core/src/skill-catalog.ts";
import { HttpError } from "./errors.ts";

export const API_PREFIX = "/api/v1";

type Json = Record<string, unknown>;

// A logical runtime ID can stay the same across CLI sign-ins. Recheck the local account
// before approving work or accepting its proof. Rejections and ordinary work never probe.
function approvalWorkflow(deps: HttpAppDeps, command: Command["body"]) {
  const { store } = deps;
  if (command.type === "request.respond" && command.payload.optionId === "approve") {
    const request = store.get("requests", command.payload.requestId);
    if (request?.kind === "workflow_approval" && request.status === "pending")
      return (request.data as { workflowId?: string } | null)?.workflowId;
  }
  if (command.type === "workflow.advance") return command.payload.workflowId;
  if ((command.type === "work_order.review" && ["passed", "na"].includes(command.payload.status)) ||
      (command.type === "work_order.control" && command.payload.action === "revise" && command.payload.reuseWorkflowId)) {
    const wo = store.get("workOrders", command.payload.workOrderId);
    if (wo?.managed && wo.managed.revision === command.payload.revision) return wo.executionPolicy.workflowId;
  }
}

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

/**
 * 网页给的 commandId 里允许的 `cmd:` 开头：只有测试用的 `cmd:test:`（M1～M4 的场景测试经 HTTP 用这个前缀）。
 * 别的 `cmd:` 是平台的确定性编号（m5-spec 5.4），网页和令牌都不能用。
 */
const WEB_TEST_COMMAND_ID_PREFIX = "cmd:test:";

/** 外部程序给的 commandId（m5-spec 5.4）：不能以 cmd: 开头、最长 400 字。网页给的只挡 cmd: 开头（测试前缀除外）。 */
export function checkGivenCommandId(given: string, client: boolean): void {
  if (client && [...given].length > CLIENT_COMMAND_ID_MAX) throw badRequest(`commandId 最长 ${CLIENT_COMMAND_ID_MAX} 字`);
  if (given.startsWith(PLATFORM_COMMAND_ID_PREFIX) && (client || !given.startsWith(WEB_TEST_COMMAND_ID_PREFIX))) {
    throw badRequest("commandId 不能以 cmd: 开头（那是平台自己的编号）");
  }
}

/** 一条写接口提交完的结果：被接受（给回你原来的 commandId），或者已经是要回的错误响应。 */
export type RouteSubmit =
  | { ok: true; commandId: string; outcome: Extract<CommandOutcome, { status: "accepted" }>; result: unknown }
  | { ok: false; response: Response };

/**
 * 按路由把请求转成命令并提交（7.1）。网页会话是 actor=user；带令牌的（m5-spec 5.4）是 actor=client，
 * 命令编号 `cmd:ext:<tokenId>:api:<你给的>`，每个令牌每分钟最多 60 条（超出 429），令牌在排队期间被吊销时 401。
 * 别的块注册同一路径的路由（比如新建令牌的响应多带配对码）时调它，规则一样。
 */
export async function submitCommandRoute(c: Context, route: CommandRoute, deps: HttpAppDeps): Promise<RouteSubmit> {
  const body = await readJsonObject(c);
  const given = commandIdOf(body, c.req.header("idempotency-key"));
  const client = clientOf(c);
  checkGivenCommandId(given, client !== null);
  if (route.command === "dot.message.send" && body.managed && typeof body.managed === "object" && "audience" in body.managed) {
    throw badRequest("网页不能指定其他受众");
  }
  const commandId = client ? ids.clientApiCommand(client.tokenId, given) : given;
  // 令牌限流（m5-spec 5.6）放在一切准备工作之前：超了就不再跑 git、加密、查文件这些（审查 D-HTTP-2）。
  if (client && deps.apiTokens && !deps.apiTokens.takeCommandSlot(client.tokenId)) {
    return { ok: false, response: apiErrorResponse("busy", "这个令牌发命令太快了（每分钟最多 60 条），请稍后再试") };
  }
  const purge = { rewrote: false };
  try {
    const payload = await payloadFor(route, body, commandId, c, deps, purge);
    const cleaned = MEMORY_TEXT_FIELDS[route.command] ? cleanMemoryText(payload, MEMORY_TEXT_FIELDS[route.command]!, deps) : null;
    const parsed = Command.safeParse({
      commandId,
      actor: client ? "client" : "user",
      issuedAt: deps.clock.now(),
      body: { type: route.command, payload },
    });
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({ ...i, path: trimPath(i.path) }));
      throw badRequest("请求参数不对", zodDetails(issues));
    }
    const command = parsed.data.body;
    const workflowId = !client && approvalWorkflow(deps, command);
    if (workflowId && !deps.store.receipt(commandId)) {
      const workflow = deps.store.get("workflows", workflowId);
      if (workflow?.managedRevision) {
        const expected = workflow.runtimeSnapshot.find(s => s.runtimeId === CODEX_RUNTIME_ID)?.loginGeneration;
        const cookie = readSessionToken(c.req.header("cookie"));
        const ok = !!expected && !!cookie && !!await deps.probeForApproval?.().catch(() => false);
        const current = deps.store.get("agentRuntimes", CODEX_RUNTIME_ID);
        const session = cookie && deps.sessions.get(sessionHashOf(cookie));
        if (!ok || current?.status.state !== "ready" || current.status.loginGeneration !== expected ||
            !session || !(Date.parse(session.expiresAt) > deps.clock.nowMs()) || c.req.raw.signal.aborted ||
            (deps.gate && deps.gate() !== "open")) {
          throw new HttpError("conflict", "无法确认本次登录、审批会话或执行器状态，请刷新并重新核对分工");
        }
      }
    }
    const token = !client && route.command === "dot.message.send" && body.managed ? readSessionToken(c.req.header("cookie")) : null;
    const submit = () => deps.sink.submit(parsed.data);
    const outcome = token && deps.configChanges
      ? await deps.configChanges.fromWeb(commandId, sessionHashOf(token), submit)
      : await submit();
    if (outcome.status === "accepted") {
      const result = outcome.result ?? null;
      return { ok: true, commandId: given, outcome, result: cleaned ? withHidden(result, cleaned.hidden) : result };
    }
    const code = normalizeCode(outcome.code);
    if (code === "invalid_token") return { ok: false, response: invalidTokenResponse() };
    const conflict = code === "conflict" ? memoryConflict(deps, route.command, payload) : null;
    return { ok: false, response: conflict ? apiErrorResponse(code, conflict.message, { currentRev: conflict.currentRev }) : apiErrorResponse(code, outcome.message) };
  } finally {
    // 这次请求改写过：命令提交完了（成没成都算），告诉 Dot 运行时别再等对应的 leak.purged。
    if (purge.rewrote) deps.purgeSettled?.(commandId);
  }
}

export function registerCommandRoutes(app: Hono, deps: HttpAppDeps): void {
  for (const route of ALL_COMMAND_ROUTES) {
    app.on(route.method, API_PREFIX + route.path, async (c) => {
      const r = await submitCommandRoute(c, route, deps);
      if (!r.ok) return r.response;
      return c.json({ commandId: r.commandId, sequence: r.outcome.sequence, result: r.result });
    });
  }
}

async function payloadFor(route: CommandRoute, body: Json, commandId: string, c: Context, deps: HttpAppDeps, purge: { rewrote: boolean }): Promise<Json> {
  const param = (name: string) => c.req.param(name) as string | undefined;
  if ((route.command === "secret.put" || route.command === "secret.delete") &&
      /^od-private-bot\.(telegram|qq)\.[a-f0-9]{32}$/.test(param("name") ?? "")) {
    throw new HttpError("web_only", "请在私用机器人设置中轮换或移除凭据");
  }
  switch (route.command) {
    case "skill.install": {
      let normalized;
      try { normalized = normalizeSkillPackage(body.package, deps.clock.now()); }
      catch (error) { throw badRequest(error instanceof Error ? error.message : "Skill 包格式不正确"); }
      const previous = deps.store.find("skillPackages", { skillId: normalized.skillId, version: normalized.version });
      if (previous.some((p) => p.contentHash !== normalized.contentHash)) throw new HttpError("conflict", "这个 Skill 版本已安装且内容不同，请使用新的版本号");
      return { package: normalized };
    }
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
        const machineId = typeof payload.machineId === "string" && payload.machineId !== "" ? payload.machineId : null;
        const probed = await deps.probeProject(payload.rootPath, machineId);
        if (probed.problem) throw badRequest(probed.problem);
        payload.isGitRepo = probed.isGitRepo;
        payload.defaultBranch = probed.defaultBranch;
        // 服务器上的：登记 realpath 以后的路径（12.5 按 (machineId, rootPath) 判重）
        if (machineId !== null && probed.rootPath !== undefined) payload.rootPath = probed.rootPath;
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
