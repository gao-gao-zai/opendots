// SPDX-License-Identifier: GPL-3.0-or-later
// 最小的日志接口；main.ts 接上真正的日志。

export interface Logger {
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
  warn: (msg, meta) => console.warn(msg, meta ?? ""),
  error: (msg, meta) => console.error(msg, meta ?? ""),
};

export const silentLogger: Logger = {
  warn: () => {},
  error: () => {},
};

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}
