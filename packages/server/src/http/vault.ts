// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库的网页接口（m5-spec 9.7、9.9～9.11、11.1）。
// - 只给网页会话：auth.ts 的 WEB_ONLY_PREFIXES 里有 /vault，带令牌的一律 403 web_only（关口没开时在认证之前就 423/503）。
// - 关口中间件不挡 /vault/**（http/gate.ts），这里各自按状态检查：
//   * GET /vault、POST /vault/unlock、POST /vault/reset：哪个关口都能用，由密钥库按自己的状态拒绝（已经解锁、默认模式没有口令、不是锁定时重置……）；
//   * 切换（POST、PUT /vault/passphrase，POST /vault/passphrase/disable，POST /vault/rotate）：关口要是 open，不然按关口回 423/503。
// - 口令只出现在请求体里：错误信息、details、日志都不带口令；请求体格式不对只报字段路径和说明（zodDetails）。
// - 还要等（429 busy、带 retryAfterMs）时加 Retry-After 头（秒，向上取整）。
// 解锁、重置成功后，app.ts 订阅密钥库的 unlocked 事件：放开关口的 locked、接着做启动第 6 步（期间关口是 maintenance）。
// 这里不等第 6 步做完：网页按 m5-spec 9.9 等 GET /api/system 报告关口打开再刷新。
import { VaultMode } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { VaultManager } from "../secrets/manager.ts";
import { VaultStateError } from "../secrets/errors.ts";
import { API_PREFIX, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { apiErrorResponse, badRequest, zodDetails } from "./errors.ts";
import { gateErrorResponse } from "./gate.ts";

/** 网页接口用到的密钥库操作（secrets/manager.ts 的 VaultManager）。 */
export type VaultControl = Pick<
  VaultManager,
  "info" | "unlock" | "reset" | "enablePassphrase" | "changePassphrase" | "disablePassphrase" | "rotate"
>;

/** 口令字段：OpenAPI 里标 format: password（m5-spec 11.1）。长度、强度由密钥库检查（9.4、9.10），这里只要是字符串。 */
const Passphrase = z.string().meta({ format: "password" });

export const VaultUnlockBody = z.object({ passphrase: Passphrase }).strict();
export const VaultResetBody = z
  .object({ confirmText: z.string(), mode: VaultMode, passphrase: Passphrase.optional() })
  .strict()
  .refine((b) => b.mode !== "passphrase" || b.passphrase !== undefined, { message: "选了口令模式要给新口令", path: ["passphrase"] });
export const VaultEnableBody = z.object({ passphrase: Passphrase, acknowledgeLoss: z.literal(true) }).strict();
export const VaultChangeBody = z.object({ current: Passphrase, next: Passphrase }).strict();
export const VaultDisableBody = z.object({ current: Passphrase }).strict();
export const VaultRotateBody = z.object({ current: Passphrase.optional() }).strict();

/** 路由表（OpenAPI 用，openapi.ts）。 */
export const VAULT_ROUTE_DOCS: readonly { method: "GET" | "POST" | "PUT"; path: string; summary: string; body: z.ZodType | null }[] = [
  { method: "GET", path: "/vault", summary: "密钥库：模式、状态、主密钥文件路径、Argon2 参数（不含盐）、错误次数、密钥个数、解不开和还没换的密钥名", body: null },
  { method: "POST", path: "/vault/unlock", summary: "用口令解锁（口令错 403 wrong_passphrase；正在算、还要等 429 busy，带 retryAfterMs）", body: VaultUnlockBody },
  { method: "POST", path: "/vault/reset", summary: "忘了口令：放弃已保存的密钥，用新的主密钥重新开始（只在锁定时）", body: VaultResetBody },
  { method: "POST", path: "/vault/passphrase", summary: "默认 → 口令模式（轮换主密钥）", body: VaultEnableBody },
  { method: "PUT", path: "/vault/passphrase", summary: "改口令（不换主密钥）", body: VaultChangeBody },
  { method: "POST", path: "/vault/passphrase/disable", summary: "口令 → 默认模式（不轮换）", body: VaultDisableBody },
  { method: "POST", path: "/vault/rotate", summary: "轮换主密钥（口令模式下带现在的口令）", body: VaultRotateBody },
];

async function parseBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const raw = await readJsonObject(c);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest("请求参数不对", zodDetails(parsed.error.issues));
  return parsed.data;
}

function retryAfterMsOf(details: unknown): number {
  if (details === null || typeof details !== "object") return 0;
  const ms = (details as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** 密钥库抛的错按它带的错误码回；429 加 Retry-After。 */
export function vaultErrorResponse(e: VaultStateError): Response {
  const res = apiErrorResponse(e.code, e.message, e.details);
  const ms = retryAfterMsOf(e.details);
  if (e.code === "busy" && ms > 0) res.headers.set("Retry-After", String(Math.ceil(ms / 1000)));
  return res;
}

export function registerVaultRoutes(app: Hono, deps: HttpAppDeps): void {
  const v = deps.vaultControl;
  // 没接上密钥库（只有 HTTP 层的测试）：这些路径落到最后的 404
  if (!v) return;
  const base = `${API_PREFIX}/vault`;
  /** 跑一个密钥库操作：成功回结果加上操作之后的状态，密钥库的错误按错误码回。 */
  const respond = async (c: Context, op: () => Promise<object>): Promise<Response> => {
    try {
      const out = await op();
      return c.json({ ...out, vault: v.info() });
    } catch (e) {
      if (e instanceof VaultStateError) return vaultErrorResponse(e);
      throw e;
    }
  };
  /** 切换要在关口打开时做（锁定、等确认搬家、维护中都不行），先看关口再看请求体。 */
  const switching = <T>(schema: z.ZodType<T>, op: (body: T) => Promise<object>) => async (c: Context): Promise<Response> => {
    const gate = deps.gate?.() ?? "open";
    if (gate !== "open") return gateErrorResponse(gate);
    const body = await parseBody(c, schema);
    return respond(c, () => op(body));
  };

  app.get(base, (c) => c.json(v.info()));

  app.post(`${base}/unlock`, async (c) => {
    const body = await parseBody(c, VaultUnlockBody);
    return respond(c, () => v.unlock(body.passphrase));
  });

  app.post(`${base}/reset`, async (c) => {
    const body = await parseBody(c, VaultResetBody);
    return respond(c, () => v.reset({ confirmText: body.confirmText, mode: body.mode, passphrase: body.passphrase }));
  });

  app.post(`${base}/passphrase`, switching(VaultEnableBody, (b) => v.enablePassphrase(b.passphrase)));
  app.put(`${base}/passphrase`, switching(VaultChangeBody, (b) => v.changePassphrase(b.current, b.next)));
  app.post(`${base}/passphrase/disable`, switching(VaultDisableBody, (b) => v.disablePassphrase(b.current)));
  app.post(`${base}/rotate`, switching(VaultRotateBody, (b) => v.rotate(b.current)));
}
