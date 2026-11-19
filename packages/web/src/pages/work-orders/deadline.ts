// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的截止时间可以填"多长时间"（m5-spec 6.7、11.2）：提交时换成带时区的截止时间（work_order.create 的 deadline，
// contracts 要求带时区，服务端存成 UTC）。到了照旧：投给 Dot 并通知你一次，不作废。
// 现在只有新建时能带截止时间：所有分支上都没有改截止时间的命令（work_order.update 不带 deadline），
// work_order.create 也只有 Dot 能发、没有给网页的 HTTP 路由，所以这里只有纯函数和表单字段（DeadlineField.tsx），等新建的入口。
import type { InputOf } from "../../api/commands.ts";
import { formatInZone } from "../schedules/scheduleForm.ts";
import type { IntervalUnit } from "../schedules/scheduleForm.ts";

export type DeadlineMode = "none" | "at" | "within";

export interface DeadlineFormState {
  mode: DeadlineMode;
  /** 到某个时间：这个浏览器时区的本地时间 "YYYY-MM-DDTHH:MM"（<input type="datetime-local">）。 */
  at: string;
  /** 多长时间：数和单位。 */
  amount: number | null;
  unit: IntervalUnit;
}

export const EMPTY_DEADLINE: DeadlineFormState = { mode: "none", at: "", amount: 3, unit: "days" };

export const DEADLINE_MODE_TEXT: Record<DeadlineMode, string> = { none: "不设", at: "到某个时间", within: "多长时间" };

const UNIT_MS: Record<IntervalUnit, number> = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

/** 最长一年；最短 5 分钟（再短 Dot 还没开始看就到了）。 */
export const DEADLINE_MAX_MS = 365 * UNIT_MS.days;
export const DEADLINE_MIN_MS = 5 * UNIT_MS.minutes;

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const pad = (n: number, w = 2) => String(Math.trunc(Math.abs(n))).padStart(w, "0");

/**
 * 写成带时区偏移的时间："2026-11-20T09:30:00+08:00"。偏移按那个时刻（夏令时前后不一样）在这个浏览器时区的；
 * offsetMin 是 Date.getTimezoneOffset() 的写法（东八区是 -480），测试可以指定。
 */
export function withOffset(d: Date, offsetMin: number = d.getTimezoneOffset()): string {
  const local = new Date(d.getTime() - offsetMin * 60_000);
  const sign = offsetMin <= 0 ? "+" : "-";
  const off = `${sign}${pad(Math.abs(offsetMin) / 60)}:${pad(Math.abs(offsetMin) % 60)}`;
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}${off}`;
}

/** "多长时间"换成毫秒；没填好时为 null。 */
export function durationMs(amount: number | null, unit: IntervalUnit): number | null {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) return null;
  return Math.round(amount * UNIT_MS[unit]);
}

/** 截止的那一刻（毫秒）；不设或者没填好时为 null。到某个时间按这个浏览器的时区解释。 */
function deadlineMs(f: DeadlineFormState, now: Date): number | null {
  if (f.mode === "within") {
    const ms = durationMs(f.amount, f.unit);
    return ms === null ? null : now.getTime() + ms;
  }
  if (f.mode === "at") {
    const m = LOCAL.exec(f.at);
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }
  return null;
}

/** 还缺什么、哪里不对；没问题（包括不设）为 null。 */
export function deadlineIssue(f: DeadlineFormState, now: Date): string | null {
  if (f.mode === "none") return null;
  const at = deadlineMs(f, now);
  if (at === null) return f.mode === "within" ? "填多长时间（大于 0）" : "选一个日期和时间";
  const left = at - now.getTime();
  if (f.mode === "at" && left <= 0) return "截止时间已经过了";
  if (left < DEADLINE_MIN_MS) return "最短 5 分钟";
  if (left > DEADLINE_MAX_MS) return "最长一年";
  return null;
}

/**
 * 提交时的 deadline（work_order.create）：带时区的截止时间；不设为 null；没填好为 undefined（不能提交）。
 * "多长时间"按提交那一刻算，所以 now 传提交时的时间。
 */
export function deadlineValue(f: DeadlineFormState, now: Date): InputOf<"work_order.create">["deadline"] | undefined {
  if (f.mode === "none") return null;
  if (deadlineIssue(f, now)) return undefined;
  const at = deadlineMs(f, now);
  return at === null ? undefined : withOffset(new Date(at));
}

/** 表单下面那一行："截止在 2026-11-20 09:30 周五（3 天后）"。没填好时为 null。tz 不给用这个浏览器的。 */
export function deadlinePreview(f: DeadlineFormState, now: Date, tz?: string): string | null {
  if (f.mode === "none") return "不设截止时间";
  if (deadlineIssue(f, now)) return null;
  const at = deadlineMs(f, now);
  if (at === null) return null;
  const when = formatInZone(new Date(at).toISOString(), tz);
  return f.mode === "within" ? `从提交时算，截止在 ${when} 前后` : `截止在 ${when}`;
}
