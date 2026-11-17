// SPDX-License-Identifier: GPL-3.0-or-later
// 适配器用的日志接口；server 的 Logger（warn、error）直接满足它。

export interface AdapterLogger {
  warn(msg: string, meta?: Record<string, unknown>): void;
  error?(msg: string, meta?: Record<string, unknown>): void;
  debug?(msg: string, meta?: Record<string, unknown>): void;
}

export const silentAdapterLogger: AdapterLogger = { warn: () => {} };

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}
