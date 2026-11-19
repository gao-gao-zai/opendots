// SPDX-License-Identifier: GPL-3.0-or-later
// HTTP 层的错误：统一格式 { error: { code, message, details? } }（7.1）。
import { ErrorCode, type ApiError } from "@opendots/contracts";

/** 错误码 → HTTP 状态码。 */
export const STATUS_BY_CODE: Record<ErrorCode, 400 | 401 | 403 | 404 | 409 | 423 | 429 | 500 | 503> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rejected: 409,
  invalid_state: 409,
  limit_exceeded: 409,
  internal: 500,
  // 里程碑 5（m5-spec 10.8、9.6、5.4、13.3）
  locked: 423,
  confirm_move: 423,
  maintenance: 503,
  busy: 429,
  wrong_passphrase: 403,
  invalid_token: 401,
  web_only: 403,
};

/** 路由里抛出它，由 app.onError 转成 ApiError 响应。 */
export class HttpError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "HttpError";
    this.code = code;
    this.details = details;
  }
  get status(): number {
    return STATUS_BY_CODE[this.code];
  }
}

/** 决策函数给的错误码是字符串，认不出的按 rejected 处理。 */
export function normalizeCode(code: string): ErrorCode {
  const r = ErrorCode.safeParse(code);
  return r.success ? r.data : "rejected";
}

export function apiErrorBody(code: ErrorCode, message: string, details?: unknown): ApiError {
  return details === undefined ? { error: { code, message } } : { error: { code, message, details } };
}

export function apiErrorResponse(code: ErrorCode, message: string, details?: unknown): Response {
  return new Response(JSON.stringify(apiErrorBody(code, message, details)), {
    status: STATUS_BY_CODE[code],
    headers: { "Content-Type": "application/json; charset=UTF-8", "Cache-Control": "no-store" },
  });
}

export const badRequest = (message: string, details?: unknown) => new HttpError("bad_request", message, details);
export const notFound = (message: string) => new HttpError("not_found", message);

/** zod 的错误转成 details：只给路径和说明，不带输入值（可能含密钥）。 */
export function zodDetails(issues: readonly { path: readonly PropertyKey[]; message: string; code?: string }[]): {
  issues: { path: string; message: string }[];
} {
  return {
    issues: issues.map((i) => ({ path: i.path.map((p) => String(p)).join("."), message: i.message })),
  };
}
