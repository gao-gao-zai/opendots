// SPDX-License-Identifier: GPL-3.0-or-later
/** Read-only upstream quota observations. A missing balance is never zero or unlimited. */
export interface QuotaWindow {
  label: string;
  remaining: number | null;
  unit: "percent" | "credits" | "requests" | "USD" | "CNY";
  resetsAt: string | null;
  unlimited?: boolean;
}
export interface PlatformQuota {
  id: string;
  name: string;
  kind: "runtime" | "provider";
  platform: string;
  status: "ok" | "stale" | "unsupported" | "unavailable" | "waiting" | "disabled" | "error";
  source: "official" | "reported" | "none";
  at: string | null;
  detail: string;
  windows: QuotaWindow[];
  limitedUntil: string | null;
  refreshable: boolean;
}
export interface QuotaOverview {
  at: string;
  intervalSeconds: number;
  refreshing: boolean;
  automatic: boolean;
  items: PlatformQuota[];
  /** Only for Dot-scoped reads. The shared account currently used by its brain, if identifiable. */
  currentId?: string | null;
}
