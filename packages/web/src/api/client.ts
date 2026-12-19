// SPDX-License-Identifier: GPL-3.0-or-later
// REST 客户端（m1-spec 7.1）：读用 GET；写一律是命令，请求体带新的 commandId（DELETE 放在 Idempotency-Key 头里）。
// 401 时通知调用方显示"请配对"页面。
import type { CommandResponse } from "@opendots/contracts";

export const API_BASE = "/api/v1";

export type Query = Record<string, string | number | boolean | null | undefined>;
export type CommandMethod = "POST" | "PATCH" | "PUT" | "DELETE";

/** 服务端返回的错误（{ error: { code, message, details } }），或者连不上。 */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ApiClient {
  url(path: string, query?: Query): string;
  get<T>(path: string, query?: Query): Promise<T>;
  getText(path: string, query?: Query): Promise<string>;
  /** 不是命令的 POST（routes.ts 的 PROBE_ROUTES：试搜、列出 MCP 工具），不带 commandId，不产生事件。 */
  post<T>(path: string, body?: Record<string, unknown>): Promise<T>;
  /** 不是命令的 PUT（m5-spec 11.1 的 PUT /vault/passphrase），同样不带 commandId。 */
  put<T>(path: string, body?: Record<string, unknown>): Promise<T>;
  command(method: CommandMethod, path: string, body?: Record<string, unknown>, retryId?: string): Promise<CommandResponse>;
}

export interface ApiClientOptions {
  fetch?: typeof fetch;
  base?: string;
  onUnauthorized?: () => void;
  newCommandId?: () => string;
}

function buildUrl(base: string, path: string, query?: Query): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return `${base}${path}${s ? `?${s}` : ""}`;
}

async function toError(res: Response): Promise<ApiRequestError> {
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  const err = (parsed as { error?: { code?: unknown; message?: unknown; details?: unknown } } | null)?.error;
  if (err && typeof err.message === "string") {
    return new ApiRequestError(res.status, typeof err.code === "string" ? err.code : "internal", err.message, err.details);
  }
  return new ApiRequestError(res.status, res.status === 401 ? "unauthorized" : "internal", `HTTP ${res.status} ${res.statusText}`.trim());
}

export function createApiClient(opts: ApiClientOptions = {}): ApiClient {
  const base = opts.base ?? API_BASE;
  const newId = opts.newCommandId ?? (() => crypto.randomUUID());
  const doFetch = (input: string, init?: RequestInit) => (opts.fetch ?? fetch)(input, init);

  async function send(url: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(url, { credentials: "same-origin", ...init });
    } catch (e) {
      throw new ApiRequestError(0, "network", "无法连接到 OpenDots 服务", String(e));
    }
    if (res.status === 401) opts.onUnauthorized?.();
    if (!res.ok) throw await toError(res);
    return res;
  }

  return {
    url: (path, query) => buildUrl(base, path, query),
    async get<T>(path: string, query?: Query): Promise<T> {
      const res = await send(buildUrl(base, path, query), { headers: { accept: "application/json" } });
      return (await res.json()) as T;
    },
    async getText(path, query) {
      const res = await send(buildUrl(base, path, query), { headers: { accept: "text/plain" } });
      return await res.text();
    },
    async post<T>(path: string, body?: Record<string, unknown>): Promise<T> {
      const res = await send(buildUrl(base, path), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      return (await res.json()) as T;
    },
    async put<T>(path: string, body?: Record<string, unknown>): Promise<T> {
      const res = await send(buildUrl(base, path), {
        method: "PUT",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      return (await res.json()) as T;
    },
    async command(method, path, body, retryId) {
      const commandId = retryId ?? newId();
      const init: RequestInit =
        method === "DELETE"
          ? { method, headers: { "idempotency-key": commandId, accept: "application/json" } }
          : {
              method,
              headers: { "content-type": "application/json", accept: "application/json" },
              body: JSON.stringify({ ...body, commandId }),
            };
      const res = await send(buildUrl(base, path), init);
      const text = await res.text();
      const parsed = text ? (JSON.parse(text) as CommandResponse) : null;
      return parsed ?? { commandId, sequence: 0 };
    },
  };
}
