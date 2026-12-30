// SPDX-License-Identifier: GPL-3.0-or-later
// Read-only official balance APIs. Endpoint allowlists are intentional: a configured
// proxy key must never be sent to a different provider merely because of its name.
import type { ProviderConfig, QuotaWindow } from "@opendots/contracts";

const MAX_RESPONSE_BYTES = 64 * 1024;
const FAILURE = "无法读取官方额度信息";
type JsonObject = Record<string, unknown>;
type Kind = "deepseek" | "moonshotai-cn" | "openrouter";

// Full base URLs, including API path, are compared verbatim. A single trailing
// slash is harmless; URL normalization must not admit userinfo, ports, queries,
// escaped paths, dot segments, or lookalike/custom proxy hosts.
const BASES: ReadonlyMap<string, Kind> = new Map([
  ["https://api.deepseek.com", "deepseek"],
  ["https://api.deepseek.com/v1", "deepseek"],
  // Official Anthropic compatibility bases, using the same account API key:
  // https://api-docs.deepseek.com/guides/anthropic_api/
  ["https://api.deepseek.com/anthropic", "deepseek"],
  ["https://api.moonshot.cn/v1", "moonshotai-cn"],
  // https://platform.kimi.com/docs/guide/claude-code-kimi
  ["https://api.moonshot.cn/anthropic", "moonshotai-cn"],
  ["https://openrouter.ai/api/v1", "openrouter"],
  // https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration
  ["https://openrouter.ai/api", "openrouter"],
]);
const DEFAULT_BASES: ReadonlyMap<string, string> = new Map([
  ["deepseek", "https://api.deepseek.com"],
  ["moonshotai-cn", "https://api.moonshot.cn/v1"],
  ["openrouter", "https://openrouter.ai/api/v1"],
]);

/** Exact endpoint recognition for runtime.modelApi.upstreamUrl as well as
 * ProviderConfig. The returned name is suitable for providerProbe; preserve the
 * actual baseUrl when constructing the config so no endpoint is guessed. */
export function providerAt(baseUrl: string): string | null {
  return BASES.get(baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl) ?? null;
}

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

/** Signed balances include debt. Empty strings, booleans, sentinels and Infinity
 * are unknown, never zero or unlimited. Do not invent a missing remaining value. */
function amount(value: unknown): number | null {
  if (typeof value === "string") {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return null;
    value = Number(value);
  }
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function window(label: string, remaining: number | null, unit: QuotaWindow["unit"], resetsAt: string | null = null): QuotaWindow {
  return { label, remaining, unit, resetsAt };
}

function instant(value: unknown): string | null {
  // Only explicit timestamps with a timezone; never derive a reset from the
  // current clock or a daily/weekly/monthly policy name.
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/** All failures are replaced with a constant message, with no raw error/cause.
 * Read the decoded stream with a hard byte limit (Content-Length is advisory). */
async function json(
  request: typeof fetch, url: string, key: string, signal: AbortSignal, optionalAccess = false,
): Promise<JsonObject | null> {
  let response: Response | undefined;
  try {
    if (signal.aborted || !key || key.length > 8192 || /[\s\x00-\x1f\x7f]/.test(key)) throw new Error(FAILURE);
    response = await request(url, {
      method: "GET", signal, redirect: "error", credentials: "omit",
      referrerPolicy: "no-referrer", cache: "no-store",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    });
    if (response.redirected || (response.url !== "" && response.url !== url)) throw new Error(FAILURE);
    if (optionalAccess && (response.status === 401 || response.status === 403)) {
      await discard(response);
      return null;
    }
    if (!response.ok) throw new Error(FAILURE);
    const length = response.headers.get("content-length");
    if (length !== null && /^\d+$/.test(length) && Number(length) > MAX_RESPONSE_BYTES) throw new Error(FAILURE);
    const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mime && mime !== "application/json" && !mime.endsWith("+json")) throw new Error(FAILURE);
    if (!response.body) throw new Error(FAILURE);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    const abort = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) throw new Error(FAILURE);
        const next = await reader.read();
        if (signal.aborted) throw new Error(FAILURE);
        if (next.done) break;
        size += next.value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error(FAILURE);
        chunks.push(next.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const decoded = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      if (!decoded || Object.hasOwn(decoded, "error")) throw new Error(FAILURE);
      return decoded;
    } finally {
      signal.removeEventListener("abort", abort);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch {
    if (response && !response.body?.locked) await discard(response);
    throw new Error(FAILURE);
  }
}

function deepseek(body: JsonObject): QuotaWindow[] {
  // https://api-docs.deepseek.com/api/get-user-balance/
  if (typeof body.is_available !== "boolean" || !Array.isArray(body.balance_infos)) throw new Error(FAILURE);
  const windows: QuotaWindow[] = [];
  for (const currency of ["CNY", "USD"] as const) {
    const entries = body.balance_infos.map(object).filter((entry) => entry?.currency === currency);
    if (entries.length) windows.push(window("账户可用余额", entries.length === 1 ? amount(entries[0]!.total_balance) : null, currency));
  }
  if (!windows.length) throw new Error(FAILURE);
  return windows;
}

function kimi(body: JsonObject): QuotaWindow[] {
  // https://platform.kimi.com/docs/api/balance : domestic endpoint, CNY.
  const data = object(body.data);
  if (!data || body.status !== true || (body.code !== undefined && body.code !== 0)) throw new Error(FAILURE);
  return [window("账户可用余额", amount(data.available_balance), "CNY")];
}

function openrouterKey(body: JsonObject): QuotaWindow[] {
  // https://openrouter.ai/docs/api-reference/limits
  // limit_remaining is key-scoped. All-time usage cannot be subtracted from
  // limit because the cap may reset daily/weekly/monthly and include BYOK.
  const data = object(body.data);
  if (!data) throw new Error(FAILURE);
  const keyWindow = window("当前密钥额度", amount(data.limit_remaining), "USD");
  // Only an explicit pair of nulls means no cap on THIS KEY. It says nothing
  // about account credit, workspace/guardrail budgets or inference availability.
  if (data.limit === null && data.limit_remaining === null) keyWindow.unlimited = true;
  const budget = object(data.effective_budget);
  const out = [keyWindow];
  if (budget) out.push(window("有效预算", amount(budget.remaining_usd), "USD", instant(budget.resets_at)));
  else if (Array.isArray(data.budgets) && data.budgets.length > 0) out.push(window("有效预算", null, "USD"));
  return out;
}

function openrouterCredits(body: JsonObject | null): QuotaWindow {
  const data = object(body?.data);
  const purchased = amount(data?.total_credits);
  const used = amount(data?.total_usage);
  const balance = purchased !== null && used !== null && purchased >= 0 && used >= 0 ? amount(purchased - used) : null;
  return window("账户余额", balance, "USD");
}

/** Select only an exact, known official API base. Custom endpoints return null
 * even if provider/label claim a supported brand. No request is made here.
 * SiliconFlow /user/info was retired 2026-08-14; no replacement is documented:
 * https://docs.siliconflow.cn/docs/release-notes/overview?release=api-service-adjustment-userinfo-endpoint-deprecation
 */
export function providerProbe(provider: ProviderConfig, request: typeof fetch = fetch): {
  platform: string;
  read: (key: string, signal: AbortSignal) => Promise<QuotaWindow[]>;
} | null {
  const base = provider.baseUrl === null ? DEFAULT_BASES.get(provider.provider) : provider.baseUrl;
  if (!base) return null;
  const kind = providerAt(base);
  if (!kind) return null;
  if (kind === "deepseek") return {
    platform: "DeepSeek",
    read: async (key, signal) => deepseek((await json(request, "https://api.deepseek.com/user/balance", key, signal))!),
  };
  if (kind === "moonshotai-cn") return {
    platform: "Kimi",
    read: async (key, signal) => kimi((await json(request, "https://api.moonshot.cn/v1/users/me/balance", key, signal))!),
  };
  return {
    platform: "OpenRouter",
    read: async (key, signal) => {
      const windows = openrouterKey((await json(request, "https://openrouter.ai/api/v1/key", key, signal))!);
      let credits: JsonObject | null = null;
      // The configured key may read its own account credits; org inference keys
      // often cannot. Never ask for or substitute an extra management key.
      try { credits = await json(request, "https://openrouter.ai/api/v1/credits", key, signal, true); }
      catch { if (signal.aborted) throw new Error(FAILURE); }
      if (signal.aborted) throw new Error(FAILURE);
      return [...windows, openrouterCredits(credits)];
    },
  };
}
