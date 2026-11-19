// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库的错误（m5-spec 9.7、9.9、9.10）。带上 HTTP 的错误码，http/app.ts 的 onError 按它回；文字里不带口令、不带密钥。
import type { ErrorCode } from "@opendots/contracts";

export class VaultStateError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "VaultStateError";
    this.code = code;
    this.details = details;
  }
}

/** 锁定时要用密钥（加密、解密、命令入库前的脱敏）：m5-spec 9.9 的兜底。 */
export class VaultLockedError extends VaultStateError {
  constructor(message = "已锁定：先输入口令解锁") {
    super("locked", message);
    this.name = "VaultLockedError";
  }
}

/** 正在切换（busy）时写入、删除密钥（9.7），或者正在算 Argon2 时又来一个（9.10）。 */
export class VaultBusyError extends VaultStateError {
  constructor(message = "密钥库正在切换，稍后再试", code: ErrorCode = "conflict", details?: unknown) {
    super(code, message, details);
    this.name = "VaultBusyError";
  }
}

/** 口令错了（403 wrong_passphrase，不用 401：网页会把 401 当成会话过期，9.10）。 */
export class WrongPassphraseError extends VaultStateError {
  constructor(details: { failedAttempts: number; retryAfterMs: number }) {
    super("wrong_passphrase", "口令不对", details);
    this.name = "WrongPassphraseError";
  }
}

/** 还没到能再试的时间（429 busy，带 retryAfterMs，9.10）。 */
export class RetryLaterError extends VaultStateError {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number, failedAttempts: number) {
    super("busy", `口令错了 ${failedAttempts} 次，${Math.ceil(retryAfterMs / 1000)} 秒后再试`, { retryAfterMs, failedAttempts });
    this.name = "RetryLaterError";
    this.retryAfterMs = retryAfterMs;
  }
}
