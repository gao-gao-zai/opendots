// SPDX-License-Identifier: GPL-3.0-or-later
import type { PlatformQuota, QuotaWindow } from "@opendots/contracts";
import type { DotKind } from "../../lib/status.ts";

export const quotaStatus: Record<PlatformQuota["status"], { label: string; kind: DotKind }> = {
  ok: { label: "已获取", kind: "run" },
  stale: { label: "快照已过期", kind: "wait" },
  unsupported: { label: "暂不支持查询", kind: "idle" },
  unavailable: { label: "暂不可用", kind: "wait" },
  waiting: { label: "等待上报", kind: "idle" },
  disabled: { label: "已停用", kind: "idle" },
  error: { label: "查询失败", kind: "err" },
};

export function quotaTime(iso: string | null): string {
  if (!iso) return "尚无记录";
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN") : "时间未知";
}

export function hasQuotaAmount(window: QuotaWindow): window is QuotaWindow & { remaining: number } {
  const value = window.remaining;
  if (value === null || !Number.isFinite(value) || window.unlimited) return false;
  if (window.unit === "percent") return value >= 0 && value <= 100;
  return window.unit !== "requests" || value >= 0;
}

/** Only an upstream's explicit unlimited flag means unlimited. Missing/invalid amounts stay unknown. */
export function quotaAmount(window: QuotaWindow): string {
  if (window.unlimited) return "不限量";
  if (!hasQuotaAmount(window)) return "未知";
  const value = window.remaining;
  const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: window.unit === "percent" ? 2 : 6 }).format(value);
  const units = { percent: "%", credits: " 点", requests: " 次", USD: " 美元", CNY: " 元" };
  return `${number}${units[window.unit]}`;
}
