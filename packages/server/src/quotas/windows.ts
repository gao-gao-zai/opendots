// SPDX-License-Identifier: GPL-3.0-or-later
import type { Account, QuotaWindow } from "@opendots/contracts";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function time(value: unknown): string | null {
  const ms = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 && ms < 8640000000000000 ? new Date(ms).toISOString() : null;
}

function percent(label: string, used: unknown, resetsAt: unknown): QuotaWindow[] {
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return [];
  return [{ label, remaining: Math.max(0, Math.round((100 - used) * 100) / 100), unit: "percent", resetsAt: time(resetsAt) }];
}

function duration(minutes: unknown, fallback: string): string {
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) return fallback;
  if (minutes % 1440 === 0) return minutes / 1440 + " 天";
  if (minutes % 60 === 0) return minutes / 60 + " 小时";
  return minutes + " 分钟";
}

function codexBucket(value: unknown, prefix: string): QuotaWindow[] {
  const bucket = object(value);
  const windows: QuotaWindow[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = object(bucket[key]);
    windows.push(...percent(prefix + duration(w.windowDurationMins, key === "primary" ? "主窗口" : "次窗口"), w.usedPercent, w.resetsAt));
  }
  const limit = object(bucket.individualLimit);
  const left = limit.remainingPercent;
  if (typeof left === "number" && left >= 0 && left <= 100) {
    windows.push({ label: prefix + "个人限额", remaining: left, unit: "percent", resetsAt: time(limit.resetsAt) });
  }
  const credits = object(bucket.credits);
  const amount = typeof credits.balance === "string" && /^-?\d+(\.\d+)?$/.test(credits.balance) ? Number(credits.balance) : NaN;
  if (credits.unlimited === true || Number.isFinite(amount)) {
    windows.push({ label: prefix + "点数", unit: "credits", resetsAt: null,
      remaining: credits.unlimited === true ? null : amount, ...(credits.unlimited === true && { unlimited: true }) });
  }
  return windows;
}

/** The legacy bucket normally duplicates an entry in the detailed result. Never sum pools. */
export function codexWindows(payload: unknown): QuotaWindow[] {
  const result = object(payload);
  const buckets = Object.entries(object(result.rateLimitsByLimitId)).slice(0, 16);
  const windows = buckets.flatMap(([name, bucket], i) => {
    const title = /^(?:codex|gpt|spark)(?:[-._][\da-z]+)*$/i.test(name) && name.length <= 40 ? name : "额度组 " + (i + 1);
    return codexBucket(bucket, title + " · ");
  });
  return windows.length ? windows : codexBucket(result.rateLimits, "");
}

function claudeLabel(type: unknown): string {
  switch (type) {
    case "five_hour": return "5 小时";
    case "seven_day": return "7 天";
    case "seven_day_opus": return "Opus · 7 天";
    case "seven_day_sonnet": return "Sonnet · 7 天";
    case "extra_usage": return "额外用量";
    default: return "最近上报";
  }
}

export function reportedWindows(kind: string, snapshot: NonNullable<Account["lastSnapshot"]>, now: number): QuotaWindow[] {
  const raw = object(snapshot.raw);
  if (typeof raw.message === "string") return []; // limit.reached has no new percentage.
  if (kind === "codex") {
    const result = codexBucket(raw, "");
    if (result.length) return result;
  }
  if (kind === "claude" && Array.isArray(raw.windows)) {
    const result = raw.windows.slice(-16).flatMap(item => {
      const w = object(item);
      if (typeof w.at !== "string" || !Number.isFinite(Date.parse(w.at)) || Date.parse(w.at) > Date.parse(snapshot.at)) return [];
      if (now - Date.parse(w.at) >= 20 * 60_000 && w.at !== snapshot.at) return [];
      const u = w.utilization;
      const used = typeof u === "number" && u <= 1 ? u * 100 : u;
      return percent(claudeLabel(w.rateLimitType), used, w.resetsAt);
    });
    if (result.length) return result;
  }
  return percent(claudeLabel(raw.rateLimitType), snapshot.usedPercent, snapshot.resetsAt);
}

/** Only the quota command envelope is meaningful. Ordinary usage and context tokens are unrelated. */
export function antigravityWindows(value: unknown): QuotaWindow[] {
  const groups = object(object(object(value).command).data).groups;
  if (!Array.isArray(groups)) return [];
  return groups.slice(0, 12).flatMap((raw, i) => {
    const group = object(raw);
    if (!Array.isArray(group.buckets)) return [];
    const name = String(group.name ?? group.display_name ?? group.label ?? "");
    const title = /gemini/i.test(name) ? "Gemini" : /claude/i.test(name) && /gpt/i.test(name) ? "Claude / GPT" : "模型组 " + (i + 1);
    return group.buckets.slice(0, 8).flatMap((item, j): QuotaWindow[] => {
      const b = object(item);
      const w = String(b.window ?? b.kind ?? b.id ?? "").replace(/^(?:gemini|3p)-/i, "");
      const label = title + " · " + (/^(weekly|7d|week|seven_day)$/i.test(w) ? "7 天"
        : /^(5h|five_hour|five_hours|18000s)$/i.test(w) ? "5 小时" : "窗口 " + (j + 1));
      const resetsAt = time(b.reset_time ?? b.resetTime ?? b.resetAt);
      const count = b.remaining_count ?? b.remainingCount;
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
        return [{ label, remaining: count, unit: "requests", resetsAt }];
      }
      const fraction = b.remaining_fraction ?? b.remainingFraction;
      if (typeof fraction !== "number" || fraction < 0 || fraction > 1) return [];
      return percent(label, (1 - fraction) * 100, resetsAt);
    });
  });
}
