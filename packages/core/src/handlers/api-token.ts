// SPDX-License-Identifier: GPL-3.0-or-later
// 外部程序的令牌（m5-spec 第 5 节）：新建、改名、吊销、领取；actor=client 的入口核对（档位、字段级的限制）；到期提醒。
// decide.ts 对 actor=client 的命令先调 checkClientCommand，watchdog.ts 的 api_token_expiring 分支转调这里。
import {
  API_TOKEN_SCOPE_RANK,
  CLIENT_COMMAND_SCOPE,
  CLIENT_FORBIDDEN_SETTING_PATHS,
  COMMAND_ROUTES,
  PRESET_RANK,
  clientCommandTokenId,
  ids,
  isClientForbiddenSettingPath,
  type ApiToken,
  type ApiTokenScope,
  type Command,
  type CommandOf,
  type CommandType,
  type DotBrain,
  type ModelRef,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { hasControlChar, must, notify, oneLine, reject } from "./helpers.ts";

type H = Pick<HandlerMap, "api_token.create" | "api_token.update" | "api_token.revoke" | "api_token.claim">;

type WatchdogPayload = CommandOf<"watchdog.fire">["payload"];

/** 到期提醒只给有效期不短于 14 天的令牌，到期前 7 天发（m5-spec 5.11）。server 的看门狗规则用同一份。 */
export const API_TOKEN_EXPIRING_MIN_LIFETIME_MS = 14 * 24 * 3600_000;
export const API_TOKEN_EXPIRING_LEAD_MS = 7 * 24 * 3600_000;

/** 外部程序新建 Dot 时权限上限不能高过默认值（dot.create 的默认 workspace_write，m5-spec 5.2"调高 permissionCeiling"）。 */
const CLIENT_DOT_CEILING_DEFAULT = "workspace_write" as const;

const FIELD_WEB_ONLY = "这项只能在网页上改";

/** 令牌还能不能用：active，而且没过期（过期按 expiresAt 算，不单独存，m5-spec 5.1）。 */
export function apiTokenUsable(t: Pick<ApiToken, "status" | "expiresAt">, nowIso: string): boolean {
  if (t.status !== "active") return false;
  return t.expiresAt === null || Date.parse(t.expiresAt) > Date.parse(nowIso);
}

function scopeShortText(have: ApiTokenScope): string {
  return have === "read" ? "这个令牌是只读的" : "这个令牌没有管理权限";
}

/** 同一条命令的路由里由服务端补上的字段（by: "user" 这类）。外部程序的载荷必须和其中一条路由的一致。 */
function routeFixedSets(type: CommandType): Record<string, unknown>[] {
  return COMMAND_ROUTES.filter((r) => r.command === type && r.fixed).map((r) => r.fixed!);
}

function checkFixedFields(cmd: Command): void {
  const sets = routeFixedSets(cmd.body.type);
  if (sets.length === 0) return;
  const p = cmd.body.payload as Record<string, unknown>;
  if (sets.some((f) => Object.entries(f).every(([k, v]) => p[k] === v))) return;
  reject("forbidden", "外部程序不能改这条命令由平台固定的字段");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * patch 碰到的第一个不许外部程序改的设置路径（m5-spec 5.2），没有返回 null。settings.update 的合并规则：
 * 对象按键递归合并，别的（数组、null、标量）整个替换。所以每个"被替换的位置"是一个叶子：叶子本身是禁区，
 * 或者禁区在它下面（把 info 整个换掉），都算碰到。
 */
export function clientForbiddenSettingPatchPath(patch: unknown, prefix = ""): string | null {
  if (!isPlainObject(patch)) {
    if (prefix === "") return null;
    return isClientForbiddenSettingPath(prefix) || CLIENT_FORBIDDEN_SETTING_PATHS.some((f) => f.startsWith(`${prefix}.`)) ? prefix : null;
  }
  for (const [k, v] of Object.entries(patch)) {
    const path = prefix === "" ? k : `${prefix}.${k}`;
    const hit = clientForbiddenSettingPatchPath(v, path);
    if (hit) return hit;
  }
  return null;
}

type ModelCombo = Pick<ModelRef, "provider" | "baseUrl" | "apiKeySecret">;

function sameCombo(a: ModelCombo, b: ModelCombo): boolean {
  return a.provider === b.provider && (a.baseUrl ?? null) === (b.baseUrl ?? null) && (a.apiKeySecret ?? null) === (b.apiKeySecret ?? null);
}

/**
 * 外部程序给 Dot 选的模型（m5-spec 5.2）：provider、baseUrl、apiKeySecret 三项只能是你在网页上配好的某个提供方的原样组合，
 * 或者地址和密钥都是 null（用供应商默认的）。改 Dot 时，保持这个 Dot 现在的组合也行（只换 modelId）。
 */
function checkClientDotModel(d: Draft, model: ModelRef | null | undefined, current: ModelRef | null): void {
  if (model === undefined || model === null) return;
  if ((model.baseUrl ?? null) === null && (model.apiKeySecret ?? null) === null) return;
  const providers = d.settings().providers;
  if (providers.some((p) => sameCombo(model, { provider: p.provider, baseUrl: p.baseUrl ?? null, apiKeySecret: p.apiKeySecret ?? null }))) return;
  if (current && sameCombo(model, current)) return;
  reject("forbidden", `${FIELD_WEB_ONLY}：Dot 模型的地址和密钥只能选网页上配好的提供方`);
}

/**
 * D-308 的"我知道它可能执行只读命令"（brain.readOnlyCommandsAck，第 16 节第 23 题）是放宽一步，只能你在网页上勾：
 * 外部程序不能把它从没勾改成勾上；这个 Dot 已经勾着的，原样带着不算改。
 */
function checkClientBrainAck(brain: DotBrain | undefined, current: DotBrain | null): void {
  if (!brain || brain.kind === "api" || !brain.readOnlyCommandsAck) return;
  if (current && current.kind !== "api" && current.readOnlyCommandsAck) return;
  reject("forbidden", `${FIELD_WEB_ONLY}：brain.readOnlyCommandsAck（"我知道它可能执行只读命令"）`);
}

/** 字段级的限制（m5-spec 5.2、5.6 第 5 点）：写在入口这一层，各处理函数不用改。 */
function checkClientFields(d: Draft, token: ApiToken, cmd: Command): void {
  const b = cmd.body;
  switch (b.type) {
    case "settings.update": {
      const hit = clientForbiddenSettingPatchPath(b.payload.patch);
      if (hit) reject("forbidden", `${FIELD_WEB_ONLY}：settings.${hit}`, { path: hit });
      return;
    }
    case "dot.create": {
      const p = b.payload;
      if (p.proposalRequestId !== null) reject("forbidden", "审批只能你在网页上处理：照总 Dot 的建议新建 Dot 要在网页上点");
      if (p.workflowPolicy === "ask_before_design_build" || p.skillIds?.length) reject("forbidden", `${FIELD_WEB_ONLY}：Skill 与执行策略`);
      if (p.allowHostAgents) reject("forbidden", `${FIELD_WEB_ONLY}：允许 Dot 派电脑任务`);
      checkClientDotModel(d, p.model, null);
      checkClientBrainAck(p.brain, null);
      if (PRESET_RANK[p.permissionCeiling] > PRESET_RANK[CLIENT_DOT_CEILING_DEFAULT]) reject("forbidden", `${FIELD_WEB_ONLY}：调高 Dot 的权限上限`);
      return;
    }
    case "dot.update": {
      const p = b.payload;
      const dot = must(d, "dots", p.dotId, "Dot");
      if (p.workflowPolicy !== undefined || p.skillIds !== undefined) reject("forbidden", `${FIELD_WEB_ONLY}：Skill 与执行策略`);
      if (p.allowHostAgents === true && !dot.allowHostAgents) reject("forbidden", `${FIELD_WEB_ONLY}：允许 Dot 派电脑任务`);
      checkClientDotModel(d, p.model, dot.model);
      checkClientBrainAck(p.brain, dot.brain);
      if (p.permissionCeiling !== undefined && PRESET_RANK[p.permissionCeiling] > PRESET_RANK[dot.permissionCeiling]) {
        reject("forbidden", `${FIELD_WEB_ONLY}：调高 Dot 的权限上限`);
      }
      return;
    }
    case "dot.resume":
      // 放行（超过花费上限继续跑，m5-spec 6.5）要管理档。
      if (b.payload.overCap !== undefined && API_TOKEN_SCOPE_RANK[token.scope] < API_TOKEN_SCOPE_RANK.admin) {
        reject("forbidden", `${scopeShortText(token.scope)}：超过花费上限放行要管理档`);
      }
      return;
    case "schedule.create":
      if ("fromRequestId" in b.payload) reject("forbidden", "审批只能你在网页上处理：定时任务申请要在网页上批准");
      return;
    case "agent.stop":
    case "agent.archive": {
      // 停止、归档在等派活批准的 Agent 会把你那张批准卡片作废：等于替你处理了审批（m5-spec 5.2、5.6）。
      const a = d.get("agents", b.payload.agentId);
      const r = a?.spawnApprovalRequestId ? d.get("requests", a.spawnApprovalRequestId) : null;
      if (r?.status === "pending") reject("forbidden", "审批只能你在网页上处理：这个 Agent 在等你批准派活，要不要它请在网页上批准或拒绝");
      return;
    }
    default:
      return;
  }
}

/**
 * actor=client 的命令先过这一关（m5-spec 5.4、5.6）：命令编号里的 tokenId 认准令牌，令牌有效（领取除外）、
 * 档位够（CLIENT_COMMAND_SCOPE，表里没有的一律 forbidden）、路由固定的字段没被改、字段级的限制。不过就 reject。
 * 返回令牌：decide 把它记在草稿上（发出方，5.7）。
 */
export function checkClientCommand(d: Draft, cmd: Command): ApiToken {
  const tokenId = clientCommandTokenId(cmd.commandId);
  if (!tokenId) reject("forbidden", "外部程序的命令编号不对");
  const token = d.get("apiTokens", tokenId);
  if (!token) reject("invalid_token", "令牌无效");
  if (cmd.body.type === "api_token.claim") {
    // 领取：令牌还是 pending，档位不看；编号必须是这个令牌的领取编号（同一个令牌只能领一次）。
    if (cmd.commandId !== ids.apiTokenClaim(cmd.body.payload.tokenId)) reject("forbidden", "领取的命令编号不对");
    return token;
  }
  // 吊销、过期之后提交的命令一律被拒（5.6 最后一点）。不说是哪一种。
  if (!apiTokenUsable(token, d.now)) reject("invalid_token", "令牌无效（吊销或过期）");
  const need = CLIENT_COMMAND_SCOPE[cmd.body.type];
  if (!need) reject("forbidden", "这件事只能在网页上做");
  if (API_TOKEN_SCOPE_RANK[token.scope] < API_TOKEN_SCOPE_RANK[need]) reject("forbidden", scopeShortText(token.scope));
  checkFixedFields(cmd);
  checkClientFields(d, token, cmd);
  return token;
}

// ---------- 令牌本身（网页上管，m5-spec 5.1、5.3、5.11） ----------

/** 名字：去掉首尾空白，1～60 字，不能有换行和控制字符，在没吊销的令牌里唯一（m5-spec 5.1）。 */
function checkTokenName(d: Draft, raw: string, selfId: string | null): string {
  const name = raw.trim();
  if (name === "") reject("bad_request", "令牌的名字不能为空");
  if ([...name].length > 60) reject("bad_request", "令牌的名字最多 60 字");
  if (hasControlChar(name)) reject("bad_request", "令牌的名字不能有换行或控制字符");
  const same = d.find("apiTokens", { name }).find((t) => t.status !== "revoked" && t.id !== selfId);
  if (same) reject("conflict", `已经有叫「${oneLine(name, 60)}」的令牌了`);
  return name;
}

function tokenIsExpired(t: ApiToken, nowIso: string): boolean {
  return t.expiresAt !== null && Date.parse(t.expiresAt) <= Date.parse(nowIso);
}

export const apiTokenHandlers: H = {
  "api_token.create"(d, cmd) {
    const p = cmd.body.payload;
    const name = checkTokenName(d, p.name, null);
    let expiresAt: string | null = null;
    if (p.expiresAt !== null) {
      const ms = Date.parse(p.expiresAt);
      if (!Number.isFinite(ms)) reject("bad_request", "到期时间的格式不对");
      if (ms <= Date.parse(d.now)) reject("bad_request", "到期时间要晚于现在");
      expiresAt = new Date(ms).toISOString();
    }
    const id = d.newId("apiToken");
    d.put("apiTokens", { id, name, scope: p.scope, status: "pending", expiresAt, createdAt: d.now, claimedAt: null, revokedAt: null, tokenHash: null });
    d.result = { tokenId: id };
  },

  "api_token.update"(d, cmd) {
    const p = cmd.body.payload;
    const t = must(d, "apiTokens", p.tokenId, "令牌");
    if (t.status === "revoked") reject("invalid_state", "令牌已经吊销了");
    const name = p.name === undefined ? t.name : checkTokenName(d, p.name, t.id);
    d.put("apiTokens", { ...t, name });
    d.result = { tokenId: t.id };
  },

  "api_token.revoke"(d, cmd) {
    const t = must(d, "apiTokens", cmd.body.payload.tokenId, "令牌");
    if (t.status === "revoked") reject("invalid_state", "令牌已经吊销了");
    d.put("apiTokens", { ...t, status: "revoked", revokedAt: d.now });
    d.result = { tokenId: t.id };
  },

  "api_token.claim"(d, cmd) {
    // 只有 HTTP 层核对配对码之后以 actor=client 提交（m5-spec 5.3 第 4 点），网页和别的身份不能直接领。
    if (!d.viaClient) reject("forbidden", "领取只能用配对码");
    const p = cmd.body.payload;
    const t = must(d, "apiTokens", p.tokenId, "令牌");
    if (t.status === "revoked") reject("invalid_state", "令牌已经吊销了");
    if (t.status === "active") reject("invalid_state", "令牌已经领取过了");
    if (tokenIsExpired(t, d.now)) reject("invalid_state", "令牌已经过期了");
    if (d.find("apiTokens", { tokenHash: p.tokenHash }).some((x) => x.id !== t.id)) reject("conflict", "令牌值重复，请重新领取");
    d.put("apiTokens", { ...t, status: "active", tokenHash: p.tokenHash, claimedAt: d.now });
    // 不是你刚做的，就去吊销（5.3 第 6 点）。
    notify(d, "api_token_claimed", `令牌「${oneLine(t.name, 60)}」已被领取`, "如果不是你刚做的，请在设置的令牌页把它吊销。");
    d.result = { tokenId: t.id, name: t.name, scope: t.scope, expiresAt: t.expiresAt };
  },
};

/**
 * 看门狗的 api_token_expiring（m5-spec 5.11）：快到期的令牌提醒你一次。watchdog.ts 转调。
 * version 是到期时间的毫秒数：令牌已吊销、到期时间变了、已经过期的跳过（timer.skipped），同一个到期时间只发一次（命令编号带它）。
 */
export function apiTokenExpiringFired(d: Draft, p: WatchdogPayload): void {
  const skip = (reason: string) => d.emit({ type: "timer.skipped", payload: { commandType: "watchdog.fire", objectId: p.objectId, reason } });
  const t = d.get("apiTokens", p.objectId);
  if (!t || t.status !== "active" || t.expiresAt === null) return skip("令牌不在用了");
  const at = Date.parse(t.expiresAt);
  if (at !== p.version) return skip("到期时间已经变了");
  if (at <= Date.parse(d.now)) return skip("令牌已经过期了");
  d.emit({ type: "watchdog.fired", payload: { rule: p.rule, objectId: p.objectId, version: p.version, repeat: p.repeat } });
  notify(d, "api_token_expiring", `令牌「${oneLine(t.name, 60)}」7 天后到期`, `到期时间 ${t.expiresAt}。到期后用它的外部程序都连不上，要继续用就在网页上新建一个。`);
}
