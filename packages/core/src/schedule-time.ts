// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务的时间计算（m5-spec 7.2）：纯函数，只用 Intl.DateTimeFormat 求时区偏移，不读时钟。
// core/src/schedule.ts 是 Agent 的调度，和这里没关系。
// - interval 按 UTC 经过的时间算，不管夏令时；
// - daily、once 按 timezone 的本地时间换算：不存在的时刻（春天拨快的空档）往后挪空档的长度（02:30 → 03:30），
//   有两次的时刻（秋天拨回）只取较早的那次。和 Temporal 的 "compatible" 规则一致（测试拿 Temporal 对照，V36）。
import type { Schedule, ScheduleInput } from "@opendots/contracts";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** 一个时刻在 tz 里的本地日期和时间。weekday 1=周一…7=周日。 */
export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function localParts(ms: number, tz: string): LocalParts {
  const out: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WEEKDAY[out.weekday ?? ""] ?? 1,
  };
}

/** tz 在 ms 这一刻比 UTC 快多少毫秒。 */
export function tzOffsetMs(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * tz 里的本地时间换成 UTC 毫秒（Temporal 的 "compatible"）：有两次的取较早的；不存在的用空档之前的偏移换算，
 * 结果就是往后挪了空档的长度。month 从 1 开始。
 */
export function localToUtc(tz: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const before = tzOffsetMs(wall - DAY_MS, tz);
  const after = tzOffsetMs(wall + DAY_MS, tz);
  const hits: number[] = [];
  for (const off of before === after ? [before] : [before, after]) {
    const t = wall - off;
    if (t + tzOffsetMs(t, tz) === wall) hits.push(t);
  }
  if (hits.length > 0) return Math.min(...hits);
  // 空档：用拨快之前的偏移，等于往后挪空档的长度。
  return wall - before;
}

/** 时区名认不认识：认识的返回规范写法（"utc" → "UTC"），不认识的返回 null。 */
export function canonicalTimeZone(tz: string): string | null {
  if (!tz || tz.length > 64) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** 平台进程当时的时区（定时任务不写时区时用它，创建时解析好存下）。 */
export function platformTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function parseHHMM(s: string): { hour: number; minute: number } {
  const [h, m] = s.split(":");
  return { hour: Number(h), minute: Number(m) };
}

/** once 的 at（"2026-11-20T09:00"）拆开；日期不存在（2 月 30 日）返回 null。 */
function parseLocalDateTime(at: string): { year: number; month: number; day: number; hour: number; minute: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(at);
  if (!m) return null;
  const [year, month, day, hour, minute] = m.slice(1).map(Number) as [number, number, number, number, number];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  if (hour > 23 || minute > 59) return null;
  return { year, month, day, hour, minute };
}

/** 某个本地日期（UTC 午夜表示）的星期几，1=周一…7=周日。 */
function weekdayOfDate(year: number, month: number, day: number): number {
  const w = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return w === 0 ? 7 : w;
}

/** 严格晚于 afterMs 的第一次（m5-spec 7.2）；没有了（once 已过）返回 null。 */
export function nextOccurrence(s: Schedule, tz: string, afterMs: number): number | null {
  switch (s.kind) {
    case "once": {
      const p = parseLocalDateTime(s.at);
      if (!p) return null;
      const t = localToUtc(tz, p.year, p.month, p.day, p.hour, p.minute);
      return t > afterMs ? t : null;
    }
    case "interval": {
      const anchor = Date.parse(s.anchor);
      const every = s.everyMinutes * MINUTE_MS;
      if (Number.isNaN(anchor) || every <= 0) return null;
      if (afterMs < anchor) return anchor;
      return anchor + (Math.floor((afterMs - anchor) / every) + 1) * every;
    }
    case "daily": {
      const times = s.times.map(parseHHMM);
      const days = s.weekdays && s.weekdays.length > 0 ? new Set(s.weekdays) : null;
      const start = localParts(afterMs, tz);
      // 从本地的前一天找起（偏移跨日时也不漏），最多找 9 天（星期几最稀的是每周一次）。
      for (let i = -1; i <= 8; i++) {
        const date = new Date(Date.UTC(start.year, start.month - 1, start.day + i));
        const y = date.getUTCFullYear();
        const mo = date.getUTCMonth() + 1;
        const dd = date.getUTCDate();
        if (days && !days.has(weekdayOfDate(y, mo, dd))) continue;
        let best: number | null = null;
        for (const t of times) {
          const at = localToUtc(tz, y, mo, dd, t.hour, t.minute);
          if (at > afterMs && (best === null || at < best)) best = at;
        }
        if (best !== null) return best;
      }
      return null;
    }
  }
}

/** [fromMs, toMs] 之间（两头都含）应发生的各次，最多 max 个（m5-spec 7.2）。 */
export function occurrencesBetween(s: Schedule, tz: string, fromMs: number, toMs: number, max = 1000): number[] {
  const out: number[] = [];
  let t = nextOccurrence(s, tz, fromMs - 1);
  while (t !== null && t <= toMs && out.length < max) {
    out.push(t);
    t = nextOccurrence(s, tz, t);
  }
  return out;
}

/** [fromMs, toMs] 之间应发生几次。interval 直接算，不一个个列；别的最多数到 max。 */
export function countOccurrences(s: Schedule, tz: string, fromMs: number, toMs: number, max = 100_000): number {
  if (toMs < fromMs) return 0;
  if (s.kind === "interval") {
    const anchor = Date.parse(s.anchor);
    const every = s.everyMinutes * MINUTE_MS;
    if (Number.isNaN(anchor) || every <= 0 || toMs < anchor) return 0;
    const first = fromMs <= anchor ? 0 : Math.ceil((fromMs - anchor) / every);
    const last = Math.floor((toMs - anchor) / every);
    return Math.min(max, Math.max(0, last - first + 1));
  }
  return occurrencesBetween(s, tz, fromMs, toMs, max).length;
}

/** 本地时间的写法："2026-11-20 09:00"。 */
export function formatLocal(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

const WEEKDAY_ZH = ["", "一", "二", "三", "四", "五", "六", "日"];

/** 时间的说法（状态板、卡片、投递）："每天 09:00"、"每周一、三 09:00、18:00"、"每 60 分钟"、"一次：2026-11-20 09:00"。 */
export function describeSchedule(s: Schedule | ScheduleInput, tz: string): string {
  const zone = `（${tz}）`;
  switch (s.kind) {
    case "once":
      return `一次：${s.at.replace("T", " ")}${zone}`;
    case "interval":
      return s.everyMinutes % 60 === 0 ? `每 ${s.everyMinutes / 60} 小时` : `每 ${s.everyMinutes} 分钟`;
    case "daily": {
      const times = s.times.join("、");
      const days = s.weekdays && s.weekdays.length > 0 && s.weekdays.length < 7 ? [...new Set(s.weekdays)].sort((a, b) => a - b) : null;
      return days ? `每周${days.map((x) => WEEKDAY_ZH[x]).join("、")} ${times}${zone}` : `每天 ${times}${zone}`;
    }
  }
}

/** 核对出错时写给调用方的正确格式（m5-spec 7.3：直接拒绝，写明正确格式）。 */
export const SCHEDULE_FORMAT_HELP =
  'schedule 的写法：{"kind":"once","at":"2026-11-20T09:00"}（按时区的本地时间）、' +
  '{"kind":"interval","everyMinutes":120}（可加 anchor，UTC 的 ISO 时间）、' +
  '{"kind":"daily","times":["09:00","18:00"],"weekdays":[1,2,3,4,5]}（1～4 个 HH:MM；weekdays 1=周一…7=周日，可不填）';

/**
 * 核对命令和工具里写的时间（m5-spec 7.1、7.3），补上 interval 的 anchor（不填为 nowMs），返回存下的 Schedule。
 * 不对时返回原因（调用方拒绝）。once 的时间要在 nowMs 之后；interval 不短于 minIntervalMin。
 */
export function normalizeSchedule(
  input: ScheduleInput,
  tz: string,
  nowMs: number,
  minIntervalMin: number,
): { ok: true; schedule: Schedule } | { ok: false; reason: string } {
  switch (input.kind) {
    case "once": {
      const p = parseLocalDateTime(input.at);
      if (!p) return { ok: false, reason: `时间 ${input.at} 不是有效的日期时间。${SCHEDULE_FORMAT_HELP}` };
      const t = localToUtc(tz, p.year, p.month, p.day, p.hour, p.minute);
      if (t <= nowMs) return { ok: false, reason: `时间 ${input.at}（${tz}）已经过去了` };
      return { ok: true, schedule: { kind: "once", at: input.at } };
    }
    case "interval": {
      if (input.everyMinutes < minIntervalMin) {
        return { ok: false, reason: `间隔太短：最少 ${minIntervalMin} 分钟（设置 schedules.minIntervalMin）。${SCHEDULE_FORMAT_HELP}` };
      }
      if (input.everyMinutes > 366 * 24 * 60) return { ok: false, reason: "间隔太长：最多 366 天" };
      const anchor = input.anchor ?? new Date(nowMs).toISOString();
      if (Number.isNaN(Date.parse(anchor))) return { ok: false, reason: `anchor ${anchor} 不是有效的时间。${SCHEDULE_FORMAT_HELP}` };
      return { ok: true, schedule: { kind: "interval", everyMinutes: input.everyMinutes, anchor: new Date(Date.parse(anchor)).toISOString() } };
    }
    case "daily": {
      const times = [...new Set(input.times)].sort();
      const weekdays = input.weekdays ? [...new Set(input.weekdays)].sort((a, b) => a - b) : undefined;
      return { ok: true, schedule: { kind: "daily", times, ...(weekdays ? { weekdays } : {}) } };
    }
  }
}
