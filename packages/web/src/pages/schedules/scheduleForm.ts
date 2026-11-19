// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务的表单（m5-spec 7.1～7.3、11.2）：时间构造器（一次 / 每隔一段时间 / 每天几点和星期几）的状态，拼 schedule.create、
// schedule.update 的请求体（改的时候只带改过的字段），照 Dot 的申请预填（"改了再批"只带你改过的 edits）。
// 时间怎么算全在服务端（core 的 schedule-time.ts，POST /schedules/preview）；这里只把下一次换成这个浏览器的时区显示。纯函数，便于测试。
import type { DotStatus, Request, Schedule, ScheduleInput, ScheduledTask } from "@opendots/contracts";
import type { InputOf } from "../../api/commands.ts";
import type { SchedulePreview } from "../../api/schedules.ts";
import { WEEKDAY_SHORT } from "../../i18n/zh.ts";
import { requestData } from "../../lib/requests.ts";
import { formatCost } from "../info/info.ts";

export type ScheduleKind = Schedule["kind"];
export type IntervalUnit = "minutes" | "hours" | "days";

export const UNIT_MINUTES: Record<IntervalUnit, number> = { minutes: 1, hours: 60, days: 1440 };
export const UNIT_TEXT: Record<IntervalUnit, string> = { minutes: "分钟", hours: "小时", days: "天" };

/** 每天最多几个时刻（contracts 的 Schedule.daily.times 是 1～4 个）。 */
export const MAX_DAILY_TIMES = 4;
export const TITLE_MAX = 120;
export const INSTRUCTION_MAX = 2000;

export interface ScheduleFormState {
  dotId: string;
  title: string;
  instruction: string;
  kind: ScheduleKind;
  /** 一次：按任务时区的本地时间 "YYYY-MM-DDTHH:MM"。 */
  onceAt: string;
  /** 每隔一段时间：数和单位。 */
  everyValue: number | null;
  everyUnit: IntervalUnit;
  /** 改的时候原来的起算点（UTC）；新建时不带，服务端用创建时间。 */
  anchor: string | null;
  /** 每天几点："HH:MM"，1～4 个。 */
  times: string[];
  /** 星期几，1=周一…7=周日；空的是每天。 */
  weekdays: number[];
  /** IANA 时区名；空的用平台的时区。 */
  timezone: string;
  catchUp: "once" | "skip";
}

export const EMPTY_SCHEDULE_FORM: ScheduleFormState = {
  dotId: "",
  title: "",
  instruction: "",
  kind: "daily",
  onceAt: "",
  everyValue: 1,
  everyUnit: "days",
  anchor: null,
  times: ["09:00"],
  weekdays: [],
  timezone: "",
  catchUp: "once",
};

/** 间隔换成好读的单位：整天的写天，整小时的写小时。 */
export function intervalFormOf(minutes: number): { everyValue: number; everyUnit: IntervalUnit } {
  if (minutes % 1440 === 0) return { everyValue: minutes / 1440, everyUnit: "days" };
  if (minutes % 60 === 0) return { everyValue: minutes / 60, everyUnit: "hours" };
  return { everyValue: minutes, everyUnit: "minutes" };
}

function timeFields(s: Schedule | ScheduleInput): Pick<ScheduleFormState, "kind" | "onceAt" | "everyValue" | "everyUnit" | "anchor" | "times" | "weekdays"> {
  const base = { onceAt: "", everyValue: EMPTY_SCHEDULE_FORM.everyValue, everyUnit: EMPTY_SCHEDULE_FORM.everyUnit, anchor: null, times: [...EMPTY_SCHEDULE_FORM.times], weekdays: [] };
  if (s.kind === "once") return { ...base, kind: "once", onceAt: s.at };
  if (s.kind === "interval") return { ...base, kind: "interval", ...intervalFormOf(s.everyMinutes), anchor: s.anchor ?? null };
  return { ...base, kind: "daily", times: [...s.times], weekdays: [...(s.weekdays ?? [])] };
}

export function formFromTask(t: ScheduledTask): ScheduleFormState {
  return { dotId: t.dotId, title: t.title, instruction: t.instruction, ...timeFields(t.schedule), timezone: t.timezone, catchUp: t.catchUp };
}

/** 改的表单和服务端的值怎么对上（审查 F-SC-5）：f 是表单现在的值，base 是载入时服务端的值，seen 是上次看到的服务端值。 */
export interface EditFormSync {
  f: ScheduleFormState;
  base: ScheduleFormState;
  seen: string;
  stale: boolean;
}

/**
 * 服务端的值变了（任务在别处被改、触发不算：触发不改表单里的几项）：你没改过表单的，换成新的；改过的不动，标 stale，页面提示一句。
 */
export function syncEditForm(s: EditFormSync, initial: ScheduleFormState): EditFormSync {
  const key = JSON.stringify(initial);
  if (s.seen === key) return s;
  if (JSON.stringify(s.f) === JSON.stringify(s.base)) return { f: initial, base: initial, seen: key, stale: false };
  return { ...s, seen: key, stale: true };
}

/** schedule_request 的 data（core 的 schedule.request 写的：标题、指令、时间、时区、补跑、理由，平台算的接下来 3 次）。 */
export interface ScheduleRequestSpec {
  title: string;
  instruction: string;
  schedule: Schedule;
  timezone: string;
  catchUp: "once" | "skip";
  reason: string;
  when: string;
  nextRuns: string[];
  nextRunsLocal: string[];
  contextTokens: number | null;
}

function strOf(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** 从请求里读申请的内容；读不出时间的为 null（老数据、坏数据）。理由在 data.reason，没有时用请求正文。 */
export function scheduleRequestOf(r: Pick<Request, "data" | "body" | "dotId">): ScheduleRequestSpec | null {
  const d = requestData(r as Request);
  const s = d.schedule as Schedule | undefined;
  if (!s || typeof s !== "object" || !("kind" in s)) return null;
  return {
    title: strOf(d.title),
    instruction: strOf(d.instruction),
    schedule: s,
    timezone: strOf(d.timezone),
    catchUp: d.catchUp === "skip" ? "skip" : "once",
    reason: strOf(d.reason) || r.body || "",
    when: strOf(d.when),
    nextRuns: strings(d.nextRuns),
    nextRunsLocal: strings(d.nextRunsLocal),
    contextTokens: typeof d.contextTokens === "number" ? d.contextTokens : null,
  };
}

export function formFromRequest(r: Pick<Request, "data" | "body" | "dotId">): ScheduleFormState | null {
  const spec = scheduleRequestOf(r);
  if (!spec) return null;
  return { dotId: r.dotId ?? "", title: spec.title, instruction: spec.instruction, ...timeFields(spec.schedule), timezone: spec.timezone, catchUp: spec.catchUp };
}

const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const LOCAL = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/;

/** 每天几点：去重、排好序。 */
export function normalizedTimes(times: readonly string[]): string[] {
  return [...new Set(times.filter((t) => HHMM.test(t)))].sort();
}

/** 表单里的时间写成 ScheduleInput；没填好时为 null（scheduleFormIssues 说缺什么）。 */
export function scheduleInputOf(f: ScheduleFormState): ScheduleInput | null {
  if (f.kind === "once") return LOCAL.test(f.onceAt) ? { kind: "once", at: f.onceAt } : null;
  if (f.kind === "interval") {
    if (f.everyValue === null || !Number.isFinite(f.everyValue) || f.everyValue <= 0) return null;
    const everyMinutes = Math.round(f.everyValue * UNIT_MINUTES[f.everyUnit]);
    return f.anchor ? { kind: "interval", everyMinutes, anchor: f.anchor } : { kind: "interval", everyMinutes };
  }
  const times = normalizedTimes(f.times);
  if (times.length === 0 || times.length > MAX_DAILY_TIMES || times.length !== f.times.length) return null;
  const weekdays = [...new Set(f.weekdays)].filter((w) => w >= 1 && w <= 7).sort((a, b) => a - b);
  return weekdays.length > 0 && weekdays.length < 7 ? { kind: "daily", times, weekdays } : { kind: "daily", times };
}

export interface ScheduleFormIssue {
  field: "dotId" | "title" | "instruction" | "time" | null;
  text: string;
}

/** 还缺什么；空数组可以提交。最小间隔看 settings.schedules.minIntervalMin（服务端也核对）。 */
export function scheduleFormIssues(f: ScheduleFormState, minIntervalMin: number): ScheduleFormIssue[] {
  const out: ScheduleFormIssue[] = [];
  if (!f.dotId) out.push({ field: "dotId", text: "选一个 Dot" });
  if (!f.title.trim()) out.push({ field: "title", text: "写个标题" });
  else if (f.title.trim().length > TITLE_MAX || /[\r\n]/.test(f.title)) out.push({ field: "title", text: `标题一行，最多 ${TITLE_MAX} 字` });
  if (!f.instruction.trim()) out.push({ field: "instruction", text: "写到点时要交给 Dot 的指令" });
  else if (f.instruction.length > INSTRUCTION_MAX) out.push({ field: "instruction", text: `指令最多 ${INSTRUCTION_MAX} 字` });
  if (f.kind === "once" && !LOCAL.test(f.onceAt)) out.push({ field: "time", text: "选一个日期和时间" });
  if (f.kind === "interval") {
    const s = scheduleInputOf(f);
    if (!s || s.kind !== "interval") out.push({ field: "time", text: "填每隔多久" });
    else if (s.everyMinutes < minIntervalMin) out.push({ field: "time", text: `间隔最少 ${minIntervalMin} 分钟（在设置的“定时任务”里可以改，15～1440）` });
  }
  if (f.kind === "daily") {
    if (f.times.length === 0) out.push({ field: "time", text: "至少填一个时刻" });
    else if (f.times.some((t) => !HHMM.test(t))) out.push({ field: "time", text: "时刻写成 HH:MM，比如 09:00" });
    else if (normalizedTimes(f.times).length !== f.times.length) out.push({ field: "time", text: "有重复的时刻" });
    else if (f.times.length > MAX_DAILY_TIMES) out.push({ field: "time", text: `每天最多 ${MAX_DAILY_TIMES} 个时刻` });
  }
  return out;
}

const orUndef = (s: string): string | undefined => (s.trim() ? s.trim() : undefined);

/** 你直接建（schedule.create 带 dotId，author 是 user）。 */
export function scheduleCreateBody(f: ScheduleFormState): Extract<InputOf<"schedule.create">, { dotId: string }> | null {
  const schedule = scheduleInputOf(f);
  if (!schedule) return null;
  const tz = orUndef(f.timezone);
  return { dotId: f.dotId, title: f.title.trim(), instruction: f.instruction, schedule, catchUp: f.catchUp, ...(tz ? { timezone: tz } : {}) };
}

type SpecPatch = Omit<InputOf<"schedule.update">, "scheduleId">;

/** 和原来比改了哪些（标题、指令、时间、时区、补跑），只带改过的。 */
function specPatch(base: { title: string; instruction: string; schedule: Schedule; timezone: string; catchUp: "once" | "skip" }, f: ScheduleFormState): SpecPatch | null {
  const out: SpecPatch = {};
  if (f.title.trim() !== base.title) out.title = f.title.trim();
  if (f.instruction !== base.instruction) out.instruction = f.instruction;
  const schedule = scheduleInputOf(f);
  if (schedule && JSON.stringify(schedule) !== JSON.stringify(base.schedule)) out.schedule = schedule;
  const tz = f.timezone.trim();
  if (tz && tz !== base.timezone) out.timezone = tz;
  if (f.catchUp !== base.catchUp) out.catchUp = f.catchUp;
  return Object.keys(out).length ? out : null;
}

/** schedule.update：只带改过的。没改时为 null。 */
export function scheduleUpdateBody(t: ScheduledTask, f: ScheduleFormState): SpecPatch | null {
  return specPatch(t, f);
}

/** 批准申请时的 edits：只带你改过的（改了指令的，之后到点时这条指令算你写的）。没改时为 undefined。 */
export function approveEdits(spec: ScheduleRequestSpec, f: ScheduleFormState): SpecPatch | undefined {
  return specPatch(spec, f) ?? undefined;
}

/** 这个浏览器的时区（Intl 认不出时为 null）。 */
export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** UTC 时间按某个时区写成 "YYYY-MM-DD HH:MM 周一"（和服务端 nextRunsLocal 的写法一样，后面加星期）。tz 不给用这个浏览器的。 */
export function formatInZone(iso: string, tz?: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday")) + 1;
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}${wd > 0 ? ` 周${WEEKDAY_SHORT[wd]}` : ""}`;
}

/** 预览里的粗估（m5-spec 7.6）："30 天约 22 次，粗估 $3.10"；给不出数的照服务端的话写。 */
export function estimateLine(p: Extract<SchedulePreview, { ok: true }>): string {
  const n = `30 天约 ${p.runsPer30Days} 次`;
  const e = p.estimate;
  if (!e) return n;
  if (e.per30DaysUsd === null) return `${n}；${e.note}`;
  return `${n}，粗估每次 ${formatCost(e.perRunUsd)}、30 天 ${formatCost(e.per30DaysUsd)}`;
}

/** 定时任务的来历：谁建的、指令是谁写的（m5-spec 7.1、7.3）。经外部程序的另外标（ViaToken）。 */
export function scheduleOriginText(t: Pick<ScheduledTask, "createdBy" | "author" | "requestId">): string {
  // 批准时改了指令、批准以后又改了指令，author 都变成 user，分不出是哪一次（审查 F-SC-3）
  if (t.createdBy === "dot") return t.author === "dot" ? "Dot 申请、你批准的，指令是 Dot 写的（它能自己撤销）" : "Dot 申请、你批准的，指令被改过（算你写的，Dot 不能撤销）";
  return "你建的，指令是你写的（Dot 不能撤销）";
}

/**
 * 经外部程序的那一句（审查 F-SC-3）：服务端改了指令时把 viaTokenId 换成这次的令牌，只记最后一次，所以：
 * - Dot 申请的：批准只能在网页上做，有令牌只可能是后来改了指令，写"经「名字」修改"；
 * - 你建的、从没改过的（建好以后没再更新过）：写"经「名字」新建"；
 * - 你建的、后来改过的：分不出令牌是新建时还是修改时写进来的，写中性的"指令经「名字」写入"。
 */
export function viaWords(t: Pick<ScheduledTask, "createdBy" | "createdAt" | "updatedAt">): { prefix: string; suffix: string } {
  if (t.createdBy === "dot") return { prefix: "经", suffix: "修改" };
  if (t.updatedAt === t.createdAt) return { prefix: "经", suffix: "新建" };
  return { prefix: "指令经", suffix: "写入" };
}

/**
 * 错过了几次（审查 F-SC-2）：错过次数里有两种（m5-spec 7.4、7.5）：平台没在运行时到点的，和上一次还没送到 Dot（Dot 暂停、出错、
 * 上下文满）就被新一次换掉的。服务端只记了一个数，这里说法放中性，不说成都是平台停机。
 */
export function missedText(t: Pick<ScheduledTask, "missedCount" | "catchUp">): string | null {
  if (t.missedCount <= 0) return null;
  const skip = t.catchUp === "skip" ? "；平台没在运行时到点的，按设置跳过、没有补" : "";
  return `有 ${t.missedCount} 次没送到 Dot：平台没在运行时到点的，或者 Dot 暂停、出错时还没收到就被下一次换掉的${skip}`;
}

/** Dot 现在收不到（暂停、出错、上下文满）：恢复后才会收到下一次。别的状态为 null。 */
export function missedDotHint(status: DotStatus | null | undefined): string | null {
  if (status === "paused") return "Dot 现在暂停着，恢复后才会收到";
  if (status === "error") return "Dot 现在出错了，重试后才会收到";
  if (status === "context_full") return "Dot 的上下文满了，压缩或新开会话后才会收到";
  return null;
}
