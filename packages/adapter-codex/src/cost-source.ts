// SPDX-License-Identifier: GPL-3.0-or-later
import { TurnPreflightError } from "@opendots/contracts";
import { RpcError } from "./jsonrpc.ts";
// Codex 的花费来源（m5-spec 2.15 的表、3.11，0 核对 V41）：先看 config/read 里生效的 model_provider，不是内置的 openai
// 直接当 unknown_auth，不调 account/read（自定义提供方时它一律返回 account: null）；是 openai 才调 account/read，
// 带约 10 秒超时（离线时 ChatGPT 登录要等 15 秒才报错）：chatgpt 标 unmetered，apiKey 标 token_estimate，
// null、超时、报错、别的种类都当 unknown_auth。读不出来的不说成订阅。
import type { CostSource } from "@opendots/contracts";
import type { JsonRpcConnection } from "./jsonrpc.ts";
import type { GetAccountResponse } from "./protocol.ts";

export type CodexCostSource = Extract<CostSource, "unmetered" | "token_estimate" | "unknown_auth">;

export interface CostSourceTimers {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

/** 没写（null、空）或者写的就是 "openai"：Codex 内置的 openai 提供方。 */
export function isBuiltinOpenAiProvider(modelProvider: string | null | undefined): boolean {
  return modelProvider === null || modelProvider === undefined || modelProvider === "" || modelProvider === "openai";
}

export const ACCOUNT_READ_TIMEOUT_MS = 10_000;

export async function detectCodexCostSource(
  conn: Pick<JsonRpcConnection, "request">,
  modelProvider: string | null | undefined,
  opts: { timeoutMs?: number; timers?: CostSourceTimers } = {},
): Promise<CodexCostSource> {
  if (!isBuiltinOpenAiProvider(modelProvider)) return "unknown_auth";
  const type = (await readCodexAccount(conn, opts))?.account?.type;
  if (type === "chatgpt") return "unmetered";
  if (type === "apiKey") return "token_estimate";
  return "unknown_auth";
}

/** 账号响应只供适配器内部使用。错误可能包含账号信息，不能转给日志或 UI。 */
export async function readCodexAccount(
  conn: Pick<JsonRpcConnection, "request">,
  opts: { timeoutMs?: number; timers?: CostSourceTimers; beforeTurn?: boolean },
): Promise<GetAccountResponse | null> {
  const timers = opts.timers ?? { setTimeout, clearTimeout };
  const ms = opts.timeoutMs ?? ACCOUNT_READ_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = timers.setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([conn.request("account/read", {}), timeout]);
  } catch (error) {
    // Only this read, before a native turn, may signal a transient refusal.
    // No upstream error text or account fields cross the adapter boundary.
    if (opts.beforeTurn && error instanceof RpcError && (error.code === 429 || error.code === 503))
      throw new TurnPreflightError("登录核对暂时繁忙，尚未发送本轮。", {});
    return null;
  } finally {
    if (timer !== undefined) timers.clearTimeout(timer);
  }
}
