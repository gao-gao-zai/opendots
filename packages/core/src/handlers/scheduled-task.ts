// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务（m5-spec 第 7 节）：申请、批准和拒绝、你直接建和改、到点触发、合并、Dot 删除时撤掉。C 块的文件。
// request.ts（D 块）的 schedule_request 分支、watchdog.ts 的 schedule_due 分支转调这里（m5-spec 第 14 节"文件冲突"）。
// 时间都在这里算好写进快照（nextRunAt），重放时不重算（7.1）；触发的命令编号固定（cmd:wd:schedule_due:<sch>:<seq>），
// seq 每次触发、改时间、暂停、恢复都加一，所以同一次到点只投一次（不变量 19）。
import {
  SCHEDULE_PENDING_REQUESTS_MAX,
  clientCommandTokenId,
  type Command,
  type CommandOf,
  type Delivery,
  type Dot,
  type Request,
  type Schedule,
  type ScheduleInput,
  type ScheduledTask,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { escapeEnvelope } from "../envelope.ts";
import {
  SCHEDULE_FORMAT_HELP,
  canonicalTimeZone,
  countOccurrences,
  describeSchedule,
  formatLocal,
  nextOccurrence,
  normalizeSchedule,
  platformTimeZone,
} from "../schedule-time.ts";
import { callerDot, deliver, hasControlChar, must, notify, oneLine, reject } from "./helpers.ts";

type H = Pick<
  HandlerMap,
  "schedule.request" | "schedule.cancel" | "schedule.create" | "schedule.update" | "schedule.pause" | "schedule.resume" | "schedule.delete"
>;

type WatchdogPayload = CommandOf<"watchdog.fire">["payload"];

/** 合并时被替换的投递写的原因（m5-spec 7.5）。 */
export const SCHEDULE_REPLACED_REASON = "被同一定时任务的新一次替换";
/** 任务撤销、删除时还没送出的那条投递写的原因。 */
const SCHEDULE_GONE_REASON = "定时任务已撤销";

const MINUTE_MS = 60_000;

/** 到点后多久内算"准时"（m5-spec 7.4 第 3 步）：max(2 × 巡检间隔, 120 秒)。 */
export function scheduleGraceMs(watchdogIntervalSec: number): number {
  return Math.max(2 * watchdogIntervalSec * 1000, 120_000);
}

/**
 * 外部程序令牌写的：记下令牌编号（m5-spec 7.3）。网页上写的为 null。
 * D 块合并后，decide 把 actor=client 的命令改写成 actor=user 再交给处理函数，发出方只记在草稿上（d.viaClient {tokenId, name}）；
 * 合并前 Draft 上还没有这个字段，先按结构读它，读不到再看 actor。D 合并到 main 之后改成 `d.viaClient?.tokenId ?? null`（见交接说明）。
 */
function viaTokenOf(d: Draft, cmd: Command): string | null {
  const via = (d as unknown as { viaClient?: { tokenId: string } | null }).viaClient;
  if (via) return via.tokenId;
  return cmd.actor === "client" ? clientCommandTokenId(cmd.commandId) : null;
}

function resolveTimezone(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") return platformTimeZone();
  const tz = canonicalTimeZone(raw.trim());
  if (!tz) reject("bad_request", `时区「${oneLine(raw, 64)}」不认识：用 IANA 时区名，比如 Asia/Shanghai、America/New_York、UTC`);
  return tz;
}

function resolveSchedule(d: Draft, input: ScheduleInput, tz: string): Schedule {
  const r = normalizeSchedule(input, tz, Date.parse(d.now), d.settings().schedules.minIntervalMin);
  if (!r.ok) reject("bad_request", r.reason);
  return r.schedule;
}

function checkTitleText(title: string): string {
  const t = title.trim();
  if (!t) reject("bad_request", "定时任务的标题不能为空");
  if (hasControlChar(t)) reject("bad_request", "定时任务的标题只能是一行，不能有换行或控制字符");
  if (t.length > 120) reject("bad_request", `定时任务的标题不能超过 120 字（现在 ${t.length} 字）`);
  return t;
}

function checkInstruction(text: string): string {
  if (!text.trim()) reject("bad_request", "定时任务的指令不能为空");
  if (text.length > 2000) reject("bad_request", `定时任务的指令不能超过 2000 字（现在 ${text.length} 字）`);
  return text;
}

/** 接下来几次（UTC 的 ISO 时间）。 */
export function nextRuns(s: Schedule, tz: string, afterMs: number, n = 3): string[] {
  const out: string[] = [];
  let t = afterMs;
  for (let i = 0; i < n; i++) {
    const next = nextOccurrence(s, tz, t);
    if (next === null) break;
    out.push(new Date(next).toISOString());
    t = next;
  }
  return out;
}

function nextRunAt(s: Schedule, tz: string, afterMs: number): string | null {
  const t = nextOccurrence(s, tz, afterMs);
  return t === null ? null : new Date(t).toISOString();
}

/** 这个 Dot 生效中的定时任务个数（m5-spec 7.1：≤ settings.schedules.maxPerDot）。 */
function checkActiveLimit(d: Draft, dotId: string, adding = 1): void {
  const max = d.settings().schedules.maxPerDot;
  const n = d.count("scheduledTasks", { dotId, status: "active" });
  if (n + adding > max) reject("limit_exceeded", `这个 Dot 生效中的定时任务已有 ${n} 个（上限 ${max}，设置 schedules.maxPerDot），先停掉或删掉不用的`);
}

/** 这个 Dot 还没批的定时任务申请。requests 表没有 dot_id 列：按 kind、status 取出（每种最多几条）再筛。 */
function pendingRequestsOf(d: Draft, dotId: string): Request[] {
  return d.find("requests", { kind: "schedule_request", status: "pending" }, { orderBy: "createdAt" }).filter((r) => r.dotId === dotId);
}

/** 申请里存下的内容（schedule.request 写，schedule.create 批准时读）。 */
interface RequestSpec {
  title: string;
  instruction: string;
  schedule: Schedule;
  timezone: string;
  catchUp: "once" | "skip";
  reason: string;
}

function specOf(r: Request): RequestSpec {
  const data = (r.data ?? {}) as Record<string, unknown>;
  return {
    title: String(data.title ?? ""),
    instruction: String(data.instruction ?? ""),
    schedule: data.schedule as Schedule,
    timezone: String(data.timezone ?? "UTC"),
    catchUp: data.catchUp === "skip" ? "skip" : "once",
    reason: String(data.reason ?? ""),
  };
}

/** 时间的说法加上下一次的本地时间（给 Dot 和你看的话）。 */
function whenText(t: Pick<ScheduledTask, "schedule" | "timezone" | "nextRunAt">): string {
  const next = t.nextRunAt ? `，下次 ${formatLocal(Date.parse(t.nextRunAt), t.timezone)}（${t.timezone}）` : "";
  return `${describeSchedule(t.schedule, t.timezone)}${next}`;
}

/** 给 Dot 的一句平台通知（held，随下一批送进去，不专门唤醒它）：你建、改、停、删它的定时任务时（状态板没有这一节的差异，第 7.6 节）。 */
function noticeToDot(d: Draft, t: ScheduledTask, text: string): void {
  if (!d.get("dots", t.dotId)) return;
  deliver(d, { dotId: t.dotId, kind: "platform_notice", source: "platform", text, attrs: { schedule: t.id }, held: true });
}

/** 还没送出的那条投递改成 dropped。返回它（没有、已送出的返回 null）。 */
function dropUndelivered(d: Draft, t: ScheduledTask, reason: string): Delivery | null {
  if (!t.lastDeliveryId) return null;
  const x = d.get("deliveries", t.lastDeliveryId);
  if (!x || (x.status !== "pending" && x.status !== "held")) return null;
  d.put("deliveries", { ...x, status: "dropped", droppedReason: reason });
  return x;
}

function newTask(
  d: Draft,
  dot: Dot,
  spec: Omit<RequestSpec, "reason">,
  meta: Pick<ScheduledTask, "author" | "viaTokenId" | "createdBy" | "requestId">,
): ScheduledTask {
  const nowMs = Date.parse(d.now);
  const next = nextRunAt(spec.schedule, spec.timezone, nowMs);
  if (next === null) reject("bad_request", "这个时间以后不会再到了");
  return d.put("scheduledTasks", {
    id: d.newId("scheduledTask"),
    dotId: dot.id,
    title: spec.title,
    instruction: spec.instruction,
    author: meta.author,
    viaTokenId: meta.viaTokenId,
    schedule: spec.schedule,
    timezone: spec.timezone,
    catchUp: spec.catchUp,
    status: "active",
    nextRunAt: next,
    seq: 0,
    lastFiredAt: null,
    lastDeliveryId: null,
    firedCount: 0,
    missedCount: 0,
    createdBy: meta.createdBy,
    requestId: meta.requestId,
    endsAt: null,
    createdAt: d.now,
    updatedAt: d.now,
  });
}

function mustTask(d: Draft, id: string): ScheduledTask {
  const t = must(d, "scheduledTasks", id, "定时任务");
  if (t.status === "deleted") reject("invalid_state", "这个定时任务已经删掉了");
  return t;
}

/**
 * 你回复 schedule_request（m5-spec 7.3）：拒绝走这里（request.respond {optionId: "decline", text}）；批准走带 fromRequestId 的 schedule.create。
 * request.ts 的 respondPlatform 转调。拒绝的理由是你写的：给 Dot 回一条 pending 的消息（source=user），平台拼的部分整段转义。
 */
export function respondScheduleRequest(d: Draft, r: Request, optionId: string | null, text: string | null): void {
  if (optionId !== "decline") reject("bad_request", "批准请提交带 fromRequestId 的 schedule.create（可以先改）；拒绝请选 decline");
  if (r.status !== "pending") reject("invalid_state", `这条申请已经处理过了（${r.status}）`);
  const reason = text?.trim() ?? "";
  d.put("requests", { ...r, status: "resolved", response: { decision: "decline", reason: reason || null }, answeredBy: "user", answeredAt: d.now, resolvedAt: d.now });
  if (!r.dotId || !d.get("dots", r.dotId)) return;
  const spec = specOf(r);
  deliver(d, {
    dotId: r.dotId,
    kind: "user_reply",
    source: "user",
    text: escapeEnvelope(`你申请的定时任务「${oneLine(spec.title, 120)}」（${r.id}），用户没有批准。${reason ? `理由：\n${reason}` : "没有写理由。"}`),
    attrs: { request: r.id },
  });
}

/**
 * 看门狗的 schedule_due（m5-spec 7.4）：到点投递，算下一次，错过的按 catchUp 补跑或记下。watchdog.ts 转调。
 * 任务不是 active、seq 对不上、还没到点的忽略（重放、晚到的旧命令）。
 */
export function scheduleDueFired(d: Draft, p: WatchdogPayload): void {
  const t = d.get("scheduledTasks", p.objectId);
  if (!t || t.status !== "active" || t.seq !== p.version || !t.nextRunAt || t.nextRunAt > d.now) {
    d.emit({ type: "timer.skipped", payload: { commandType: "watchdog.fire", objectId: p.objectId, reason: "定时任务的状态已经变了" } });
    return;
  }
  d.emit({ type: "watchdog.fired", payload: { rule: p.rule, objectId: p.objectId, version: p.version, repeat: p.repeat } });
  const dot = d.get("dots", t.dotId);
  if (!dot) {
    // Dot 不在了：任务跟着撤掉（7.3 最后一条）。
    d.put("scheduledTasks", { ...t, status: "deleted", nextRunAt: null, seq: t.seq + 1, updatedAt: d.now });
    return;
  }
  const nowMs = Date.parse(d.now);
  const dueMs = Date.parse(t.nextRunAt);
  const lateMs = nowMs - dueMs;
  // [nextRunAt, 现在] 之间应发生的次数减一：这次之外错过的。
  const missed = Math.max(0, countOccurrences(t.schedule, t.timezone, dueMs, nowMs) - 1);
  const onTime = lateMs <= scheduleGraceMs(d.settings().watchdog.intervalSec);
  const next = t.schedule.kind === "once" ? null : nextRunAt(t.schedule, t.timezone, nowMs);
  const ended = next === null || (t.endsAt !== null && next > t.endsAt);
  let patch: Partial<ScheduledTask>;
  if (onTime || t.catchUp === "once") {
    // 合并（7.5）：每个任务最多一条没送达的投递。上一条还在 pending、held 的，改成 dropped，错过的次数累加到这一条里。
    const prev = dropUndelivered(d, t, SCHEDULE_REPLACED_REASON);
    const carried = prev ? 1 + (Number(prev.attrs.missed ?? 0) || 0) : 0;
    const totalMissed = missed + carried;
    const attrs: Record<string, string> = {
      schedule: t.id,
      due: t.nextRunAt,
      late_min: String(Math.max(0, Math.floor(lateMs / MINUTE_MS))),
      missed: String(totalMissed),
      next: ended ? "" : next!,
    };
    if (t.viaTokenId) {
      const tok = d.get("apiTokens", t.viaTokenId);
      attrs.via_client = tok?.name ?? t.viaTokenId;
    }
    const dl = deliver(d, {
      dotId: dot.id,
      kind: "scheduled_task",
      // 来源等于指令的作者（D-207）：Dot 写的指令不能挂 platform。经外部程序写的照外部内容转义（不变量 15）。
      source: t.author,
      text: t.author === "user" && t.viaTokenId ? escapeEnvelope(t.instruction) : t.instruction,
      attrs,
    });
    patch = { lastDeliveryId: dl.id, firedCount: t.firedCount + 1, missedCount: t.missedCount + missed + (prev ? 1 : 0) };
  } else {
    // catchUp: skip（停机、睡眠超过宽限）：不投递，只记下。
    patch = { missedCount: t.missedCount + missed + 1 };
    if (t.schedule.kind === "once") {
      notify(d, "schedule_missed", `定时任务没有执行：${oneLine(t.title, 120)}`, `一次性定时任务 ${t.id}「${oneLine(t.title, 120)}」本该在 ${formatLocal(dueMs, t.timezone)}（${t.timezone}）执行，那时平台没在运行；它设的是错过就跳过，已结束。`, {
        dotId: dot.id,
        id: `ntf:schedule_missed:${t.id}`,
      });
    }
  }
  d.put("scheduledTasks", {
    ...t,
    ...patch,
    status: ended ? "ended" : "active",
    nextRunAt: ended ? null : next,
    seq: t.seq + 1,
    lastFiredAt: d.now,
    updatedAt: d.now,
  });
}

/**
 * Dot 没了（m5-spec 7.3）：它的定时任务都转 deleted，待批的申请撤销。现在没有删除 Dot 的命令（dot.delete），
 * 没有调用点；以后加删除 Dot 时在那里调它。
 */
export function onDotDeleted(d: Draft, dotId: string): void {
  for (const t of d.find("scheduledTasks", { dotId, status: ["active", "paused", "ended"] })) {
    dropUndelivered(d, t, SCHEDULE_GONE_REASON);
    d.put("scheduledTasks", { ...t, status: "deleted", nextRunAt: null, seq: t.seq + 1, updatedAt: d.now });
  }
  for (const r of pendingRequestsOf(d, dotId)) d.put("requests", { ...r, status: "cancelled", resolvedAt: d.now });
}

export const scheduledTaskHandlers: H = {
  // Dot 申请（工具 schedule_request 的 create）：进你的收件箱，你批准才生效。只能给自己建（D-63）。
  "schedule.request"(d, cmd) {
    const p = cmd.body.payload;
    // 只有 Dot 自己能申请（第 13 节的命令表）；你直接建用 schedule.create。callerDot 认准会话，payload 里的 dotId 不是自己的拒绝。
    const dot = callerDot(d, cmd) ?? reject("forbidden", "只有 Dot 能申请定时任务；你直接建请用 schedule.create");
    const title = checkTitleText(p.title);
    const instruction = checkInstruction(p.instruction);
    const timezone = resolveTimezone(p.timezone);
    const schedule = resolveSchedule(d, p.schedule, timezone);
    if (!p.reason.trim()) reject("bad_request", "请写为什么需要这个定时任务（reason）");
    const pending = pendingRequestsOf(d, dot.id);
    if (pending.length >= SCHEDULE_PENDING_REQUESTS_MAX) {
      reject("limit_exceeded", `你已有 ${pending.length} 条定时任务申请在等用户批准（最多 ${SCHEDULE_PENDING_REQUESTS_MAX} 条），等用户处理后再申请`);
    }
    checkActiveLimit(d, dot.id);
    const nowMs = Date.parse(d.now);
    const runs = nextRuns(schedule, timezone, nowMs);
    if (runs.length === 0) reject("bad_request", `这个时间以后不会再到了。${SCHEDULE_FORMAT_HELP}`);
    const session = dot.currentSessionId ? d.get("dotSessions", dot.currentSessionId) : null;
    const when = describeSchedule(schedule, timezone);
    const req = d.put("requests", {
      id: d.newId("request"),
      kind: "schedule_request",
      status: "pending",
      responseCapability: "platform",
      agentId: null,
      dotId: dot.id,
      turnId: null,
      generation: null,
      nativeMethod: null,
      nativeParams: null,
      title: `「${oneLine(dot.name, 60)}」申请定时任务：${oneLine(title, 120)}`,
      body: p.reason,
      hasFullText: true,
      isBlocking: false,
      // "批准"由网页打开预填的表单（可以先改），提交带 fromRequestId 的 schedule.create；"拒绝"走 request.respond。
      options: [{ id: "decline", label: "拒绝" }],
      data: {
        title,
        instruction,
        schedule,
        timezone,
        catchUp: p.catchUp,
        reason: p.reason,
        when,
        // 平台算好的接下来 3 次（7.3）；粗估花费按 Dot 当前上下文和模型单价算，见 POST /api/schedules/preview。
        nextRuns: runs,
        nextRunsLocal: runs.map((x) => formatLocal(Date.parse(x), timezone)),
        contextTokens: session?.lastContextTokens ?? null,
      },
      response: null,
      answeredBy: null,
      notResumableReason: null,
      reminders: 0,
      createdAt: d.now,
      answeredAt: null,
      resolvedAt: null,
    });
    d.result = {
      requestId: req.id,
      status: "pending",
      note: `已提交申请 ${req.id}，等用户批准。批准前不会执行；时间：${when}，接下来 ${runs.map((x) => formatLocal(Date.parse(x), timezone)).join("、")}`,
    };
  },

  // Dot 撤销（工具 schedule_request 的 cancel）：只能撤自己建、指令也还是自己写的任务，或者自己还没批的申请。是收紧，立刻生效。
  "schedule.cancel"(d, cmd) {
    const p = cmd.body.payload;
    // 只有 Dot 自己能撤（你停、删用 schedule.pause、schedule.delete）。
    const dot = callerDot(d, cmd) ?? reject("forbidden", "只有 Dot 能用 schedule.cancel；你停掉、删掉定时任务请用 schedule.pause、schedule.delete");
    if (!!p.scheduleId === !!p.requestId) reject("bad_request", "scheduleId、requestId 给一个：撤销定时任务给 scheduleId（sch_ 开头），撤销申请给 requestId（req_ 开头）");
    if (p.requestId) {
      const r = must(d, "requests", p.requestId, "申请");
      if (r.kind !== "schedule_request" || r.dotId !== dot.id) reject("forbidden", "这不是你的定时任务申请");
      if (r.status !== "pending") reject("invalid_state", `这条申请已经处理过了（${r.status}）`);
      d.put("requests", { ...r, status: "cancelled", response: { decision: "cancelled", reason: p.reason }, resolvedAt: d.now });
      d.result = { requestId: r.id, status: "cancelled" };
      return;
    }
    const t = mustTask(d, p.scheduleId!);
    if (t.dotId !== dot.id) reject("forbidden", "这不是你的定时任务");
    if (t.createdBy !== "dot" || t.author !== "dot") {
      reject("forbidden", "这个定时任务是用户建的（或改过的），要停请在汇报里请用户处理");
    }
    dropUndelivered(d, t, SCHEDULE_GONE_REASON);
    d.put("scheduledTasks", { ...t, status: "deleted", nextRunAt: null, seq: t.seq + 1, updatedAt: d.now });
    d.result = { scheduleId: t.id, status: "deleted" };
  },

  // 你直接建，或者带 fromRequestId 批准 Dot 的申请（可以先改，改了指令的 author 变成 user）。
  "schedule.create"(d, cmd) {
    const p = cmd.body.payload;
    if ("fromRequestId" in p) {
      const r = must(d, "requests", p.fromRequestId, "申请");
      if (r.kind !== "schedule_request") reject("bad_request", "这不是定时任务申请");
      if (r.status !== "pending") reject("invalid_state", `这条申请已经处理过了（${r.status}）`);
      if (!r.dotId) reject("invalid_state", "申请里没有 Dot");
      const dot = must(d, "dots", r.dotId, "Dot");
      const base = specOf(r);
      const e = p.edits ?? {};
      const timezone = e.timezone !== undefined ? resolveTimezone(e.timezone) : base.timezone;
      const schedule = e.schedule !== undefined ? resolveSchedule(d, e.schedule, timezone) : base.schedule;
      const title = e.title !== undefined ? checkTitleText(e.title) : base.title;
      const instruction = e.instruction !== undefined ? checkInstruction(e.instruction) : base.instruction;
      // ScheduleSpecInput.partial() 里 catchUp 的默认值还在（不写也解析成 once），所以这里拿到的总是有值：照它（契约的问题，见交接说明）。
      const catchUp = e.catchUp ?? base.catchUp;
      const edited = instruction !== base.instruction;
      checkActiveLimit(d, dot.id);
      const t = newTask(d, dot, { title, instruction, schedule, timezone, catchUp }, {
        author: edited ? "user" : "dot",
        viaTokenId: edited ? viaTokenOf(d, cmd) : null,
        createdBy: "dot",
        requestId: r.id,
      });
      const changes = [
        title !== base.title ? "标题" : null,
        JSON.stringify(schedule) !== JSON.stringify(base.schedule) || timezone !== base.timezone ? "时间" : null,
        edited ? "指令（之后到点时这条指令算用户写的，你不能撤销它）" : null,
        catchUp !== base.catchUp ? "补跑方式" : null,
      ].filter((x): x is string => x !== null);
      d.put("requests", {
        ...r,
        status: "resolved",
        response: { decision: "approve", scheduleId: t.id, edited: changes },
        answeredBy: "user",
        answeredAt: d.now,
        resolvedAt: d.now,
      });
      // 给 Dot 回一条 held 的消息，不专门唤醒它（7.3）。平台拼的话里引用了 Dot 写的标题：整段转义。
      deliver(d, {
        dotId: dot.id,
        kind: "user_reply",
        source: "user",
        text: escapeEnvelope(
          `用户批准了你申请的定时任务 ${t.id}「${oneLine(t.title, 120)}」（${r.id}）：${whenText(t)}。${changes.length > 0 ? `批准前改了：${changes.join("、")}。` : ""}`,
        ),
        attrs: { request: r.id, schedule: t.id },
        held: true,
      });
      d.result = { scheduleId: t.id, requestId: r.id, nextRunAt: t.nextRunAt, author: t.author };
      return;
    }
    const dot = must(d, "dots", p.dotId, "Dot");
    const timezone = resolveTimezone(p.timezone);
    const schedule = resolveSchedule(d, p.schedule, timezone);
    const title = checkTitleText(p.title);
    const instruction = checkInstruction(p.instruction);
    checkActiveLimit(d, dot.id);
    const t = newTask(d, dot, { title, instruction, schedule, timezone, catchUp: p.catchUp }, {
      author: "user",
      viaTokenId: viaTokenOf(d, cmd),
      createdBy: "user",
      requestId: null,
    });
    noticeToDot(d, t, `用户给你建了定时任务 ${t.id}「${oneLine(t.title, 120)}」：${whenText(t)}。到点时平台把指令投给你。`);
    d.result = { scheduleId: t.id, nextRunAt: t.nextRunAt, author: t.author };
  },

  // 只有你能改（管理档令牌也行）。改了时间的重算 nextRunAt，seq 加一；改了指令的 author 变成 user，viaTokenId 跟着这次是谁改的。
  "schedule.update"(d, cmd) {
    const p = cmd.body.payload;
    const t = mustTask(d, p.scheduleId);
    const timezone = p.timezone !== undefined ? resolveTimezone(p.timezone) : t.timezone;
    const schedule = p.schedule !== undefined ? resolveSchedule(d, p.schedule, timezone) : t.schedule;
    const title = p.title !== undefined ? checkTitleText(p.title) : t.title;
    const instruction = p.instruction !== undefined ? checkInstruction(p.instruction) : t.instruction;
    // 同上：catchUp 不写也解析成 once。
    const catchUp = p.catchUp ?? t.catchUp;
    const timeChanged = p.schedule !== undefined || p.timezone !== undefined;
    const instructionChanged = instruction !== t.instruction;
    let status = t.status;
    let next = t.nextRunAt;
    if (timeChanged) {
      next = nextRunAt(schedule, timezone, Date.parse(d.now));
      if (status === "ended" && next !== null) {
        checkActiveLimit(d, t.dotId);
        status = "active";
      }
      if (next === null && status === "active") reject("bad_request", "这个时间以后不会再到了");
    }
    const after = d.put("scheduledTasks", {
      ...t,
      title,
      instruction,
      schedule,
      timezone,
      catchUp,
      status,
      nextRunAt: status === "ended" ? null : next,
      seq: t.seq + 1,
      ...(instructionChanged ? { author: "user" as const, viaTokenId: viaTokenOf(d, cmd) } : {}),
      updatedAt: d.now,
    });
    noticeToDot(d, after, `用户改了你的定时任务 ${after.id}「${oneLine(after.title, 120)}」：${whenText(after)}。`);
    d.result = { scheduleId: t.id, nextRunAt: after.nextRunAt, status: after.status };
  },

  "schedule.pause"(d, cmd) {
    const t = mustTask(d, cmd.body.payload.scheduleId);
    if (t.status !== "active") reject("invalid_state", `只有生效中的定时任务能暂停（现在是 ${t.status}）`);
    const after = d.put("scheduledTasks", { ...t, status: "paused", seq: t.seq + 1, updatedAt: d.now });
    noticeToDot(d, after, `用户暂停了你的定时任务 ${t.id}「${oneLine(t.title, 120)}」，恢复前不会到点投递。`);
    d.result = { scheduleId: t.id, status: "paused" };
  },

  "schedule.resume"(d, cmd) {
    const t = mustTask(d, cmd.body.payload.scheduleId);
    if (t.status !== "paused") reject("invalid_state", `只有暂停的定时任务能恢复（现在是 ${t.status}）`);
    checkActiveLimit(d, t.dotId);
    // 从现在起算下一次：暂停期间该发的不补（不算错过）。一次性的已经过了时间就结束。
    const next = nextRunAt(t.schedule, t.timezone, Date.parse(d.now));
    const after = d.put("scheduledTasks", { ...t, status: next === null ? "ended" : "active", nextRunAt: next, seq: t.seq + 1, updatedAt: d.now });
    noticeToDot(d, after, `用户恢复了你的定时任务 ${t.id}「${oneLine(t.title, 120)}」：${whenText(after)}。`);
    d.result = { scheduleId: t.id, status: after.status, nextRunAt: after.nextRunAt };
  },

  "schedule.delete"(d, cmd) {
    const t = mustTask(d, cmd.body.payload.scheduleId);
    dropUndelivered(d, t, SCHEDULE_GONE_REASON);
    d.put("scheduledTasks", { ...t, status: "deleted", nextRunAt: null, seq: t.seq + 1, updatedAt: d.now });
    noticeToDot(d, t, `用户删掉了你的定时任务 ${t.id}「${oneLine(t.title, 120)}」。`);
    d.result = { scheduleId: t.id, status: "deleted" };
  },
};
