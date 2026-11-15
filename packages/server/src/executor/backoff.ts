// SPDX-License-Identifier: GPL-3.0-or-later
// 默认退避（5.5）：第 n 次失败后等 2^(n-1) 秒，最多 60 秒。

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 60_000;

export function defaultBackoff(attempt: number): number {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(BACKOFF_BASE_MS * 2 ** (n - 1), BACKOFF_CAP_MS);
}
