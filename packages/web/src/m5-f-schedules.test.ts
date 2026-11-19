// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，定时任务（m5-spec 7、11.2）：时间构造器的状态和请求体（一次 / 每隔 / 每天几点和星期几，改的时候只带改过的）、
// 下一次换成这个浏览器的时区、粗估那一句；定时任务页（列表按 Dot 筛选、"经「名字」"、详情的暂停 / 恢复 / 删除和错过几次、
// 新建、"改了再批"照申请预填）、预览（任务时区和这个浏览器两列）；收件箱里 schedule_request 的卡片（完整指令、时间、接下来 3 次、
// 粗估、Dot 写的理由；批准、改了再批、拒绝要写理由）。服务端渲染跑一遍（node 环境），数据事先放进查询缓存。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { Schedule } from "@opendots/contracts";
import { qk } from "./api/keys.ts";
import type { SchedulePreview } from "./api/schedules.ts";
import { RequestCard, requestSummary } from "./components/RequestCard.tsx";
import { scheduleRequestBlocked, upcomingRuns } from "./pages/schedules/ScheduleRequestDetails.tsx";
import { responseUi } from "./lib/requests.ts";
import { links, parseHash } from "./lib/router.ts";
import { SchedulesSettings } from "./pages/settings/SchedulesSettings.tsx";
import { SchedulesPage, rowSub } from "./pages/schedules/SchedulesPage.tsx";
import {
  EMPTY_SCHEDULE_FORM,
  approveEdits,
  estimateLine,
  formFromRequest,
  formFromTask,
  formatInZone,
  intervalFormOf,
  missedDotHint,
  missedText,
  scheduleCreateBody,
  scheduleFormIssues,
  scheduleInputOf,
  scheduleOriginText,
  scheduleRequestOf,
  scheduleUpdateBody,
  syncEditForm,
  viaWords,
} from "./pages/schedules/scheduleForm.ts";
import { DOT_INSTRUCTION_EDIT_NOTE, STALE_EDIT_NOTE, ScheduleForm } from "./pages/schedules/ScheduleForm.tsx";
import type { ScheduleFormState } from "./pages/schedules/scheduleForm.ts";
import { dot, request, scheduleRow, tokenView } from "./test/fixtures.ts";
import { emptyPage, ssr } from "./test/ssr.ts";

const form = (over: Partial<ScheduleFormState> = {}): ScheduleFormState => ({ ...EMPTY_SCHEDULE_FORM, dotId: "dot_1", title: "看 CI", instruction: "看一眼 CI", ...over });

const okPreview = (over: Partial<Extract<SchedulePreview, { ok: true }>> = {}): Extract<SchedulePreview, { ok: true }> => ({
  ok: true,
  timezone: "Asia/Shanghai",
  schedule: { kind: "daily", times: ["09:00"] },
  describe: "每天 09:00（Asia/Shanghai）",
  nextRuns: ["2026-11-20T01:00:00.000Z", "2026-11-21T01:00:00.000Z", "2026-11-22T01:00:00.000Z"],
  nextRunsLocal: ["2026-11-20 09:00", "2026-11-21 09:00", "2026-11-22 09:00"],
  runsPer30Days: 30,
  estimate: { perRunUsd: 0.12, per30DaysUsd: 3.6, contextTokens: 40_000, priceRef: "claude-x", note: "粗估：按 Dot 现在约 4 万 token 的上下文、每次都要重写缓存算" },
  ...over,
});

const REQ_SCHEDULE: Schedule = { kind: "daily", times: ["09:00"], weekdays: [1, 2, 3, 4, 5] };

function scheduleRequest(over: Parameters<typeof request>[0] = {}) {
  return request({
    id: "req_s1",
    kind: "schedule_request",
    agentId: null,
    title: "申请定时任务：工作日早上看 CI",
    body: "每天早上先看 CI，挂了就派 Agent 修，省得你来叫我",
    isBlocking: false,
    data: {
      title: "工作日早上看 CI",
      instruction: "看一下昨晚的 CI 有没有挂；挂了就派一个 Agent 修，修好了告诉用户。\n第二行：别动 main。",
      schedule: REQ_SCHEDULE,
      timezone: "Asia/Shanghai",
      catchUp: "skip",
      reason: "每天早上先看 CI，挂了就派 Agent 修，省得你来叫我",
      when: "每周一、二、三、四、五 09:00（Asia/Shanghai）",
      nextRuns: ["2026-11-20T01:00:00.000Z", "2026-11-23T01:00:00.000Z", "2026-11-24T01:00:00.000Z"],
      nextRunsLocal: ["2026-11-20 09:00", "2026-11-23 09:00", "2026-11-24 09:00"],
      contextTokens: 40_000,
    },
    ...over,
  });
}

describe("时间构造器（m5-spec 7.2）", () => {
  it("每隔一段时间换成好读的单位；拼出的 ScheduleInput 和 contracts 的写法一样", () => {
    expect(intervalFormOf(1440)).toEqual({ everyValue: 1, everyUnit: "days" });
    expect(intervalFormOf(120)).toEqual({ everyValue: 2, everyUnit: "hours" });
    expect(intervalFormOf(90)).toEqual({ everyValue: 90, everyUnit: "minutes" });
    expect(scheduleInputOf(form({ kind: "interval", everyValue: 2, everyUnit: "hours" }))).toEqual({ kind: "interval", everyMinutes: 120 });
    expect(scheduleInputOf(form({ kind: "once", onceAt: "2026-12-01T08:30" }))).toEqual({ kind: "once", at: "2026-12-01T08:30" });
    expect(scheduleInputOf(form({ kind: "once", onceAt: "" }))).toBeNull();
    // 时刻排好序；星期几全勾等于每天，不带 weekdays
    expect(scheduleInputOf(form({ times: ["18:00", "09:00"], weekdays: [5, 1] }))).toEqual({ kind: "daily", times: ["09:00", "18:00"], weekdays: [1, 5] });
    expect(scheduleInputOf(form({ weekdays: [1, 2, 3, 4, 5, 6, 7] }))).toEqual({ kind: "daily", times: ["09:00"] });
  });

  it("还缺什么：Dot、标题、指令、时间；间隔不能小于设置里的最小值；每天的时刻不能重复", () => {
    const blank = { ...EMPTY_SCHEDULE_FORM };
    expect(scheduleFormIssues(blank, 60).map((x) => x.field)).toEqual(["dotId", "title", "instruction"]);
    expect(scheduleFormIssues(form({ kind: "interval", everyValue: 30, everyUnit: "minutes" }), 60)).toEqual([
      { field: "time", text: "间隔最少 60 分钟（在设置的“定时任务”里可以改，15～1440）" },
    ]);
    expect(scheduleFormIssues(form({ kind: "interval", everyValue: 30, everyUnit: "minutes" }), 15)).toEqual([]);
    expect(scheduleFormIssues(form({ times: ["09:00", "09:00"] }), 60)[0]?.text).toBe("有重复的时刻");
    expect(scheduleFormIssues(form({ kind: "once" }), 60)[0]?.text).toBe("选一个日期和时间");
    expect(scheduleFormIssues(form({ title: "两\n行" }), 60)[0]?.field).toBe("title");
  });

  it("新建：时区不填不带（用平台的）；改：只带改过的，没改为 null", () => {
    expect(scheduleCreateBody(form())).toEqual({ dotId: "dot_1", title: "看 CI", instruction: "看一眼 CI", schedule: { kind: "daily", times: ["09:00"] }, catchUp: "once" });
    expect(scheduleCreateBody(form({ timezone: " Asia/Tokyo " }))?.timezone).toBe("Asia/Tokyo");
    const t = scheduleRow();
    const f = formFromTask(t);
    expect(f.weekdays).toEqual([1, 2, 3, 4, 5]);
    expect(scheduleUpdateBody(t, f)).toBeNull();
    expect(scheduleUpdateBody(t, { ...f, times: ["10:00"] })).toEqual({ schedule: { kind: "daily", times: ["10:00"], weekdays: [1, 2, 3, 4, 5] } });
    expect(scheduleUpdateBody(t, { ...f, catchUp: "skip", title: "看 CI " })).toEqual({ catchUp: "skip", title: "看 CI" });
    // 每隔一段时间的改：原来的起算点照带，不另起
    const iv = scheduleRow({ schedule: { kind: "interval", everyMinutes: 120, anchor: "2026-11-19T00:00:00.000Z" } });
    expect(scheduleUpdateBody(iv, formFromTask(iv))).toBeNull();
    expect(scheduleUpdateBody(iv, { ...formFromTask(iv), everyValue: 3 })).toEqual({ schedule: { kind: "interval", everyMinutes: 180, anchor: "2026-11-19T00:00:00.000Z" } });
  });

  it("下一次换成某个时区的本地时间，后面写星期；粗估那一句", () => {
    expect(formatInZone("2026-11-20T01:00:00.000Z", "Asia/Shanghai")).toBe("2026-11-20 09:00 周五");
    expect(formatInZone("2026-11-20T01:00:00.000Z", "UTC")).toBe("2026-11-20 01:00 周五");
    expect(formatInZone("2026-11-20T01:00:00.000Z", "America/Los_Angeles")).toBe("2026-11-19 17:00 周四");
    expect(estimateLine(okPreview())).toBe("30 天约 30 次，粗估每次 $0.12、30 天 $3.60");
    expect(estimateLine(okPreview({ estimate: null }))).toBe("30 天约 30 次");
    const unknown = okPreview({ estimate: { perRunUsd: null, per30DaysUsd: null, contextTokens: null, priceRef: null, note: "单价未知，估不出" } });
    expect(estimateLine(unknown)).toBe("30 天约 30 次；单价未知，估不出");
  });

  it("来历、经外部程序的动词、错过几次", () => {
    expect(scheduleOriginText({ createdBy: "user", author: "user", requestId: null })).toContain("你建的");
    expect(scheduleOriginText({ createdBy: "dot", author: "dot", requestId: "req_1" })).toContain("它能自己撤销");
    expect(scheduleOriginText({ createdBy: "dot", author: "user", requestId: "req_1" })).toContain("指令被改过（算你写的");
    // 审查 F-SC-3：你建的、建好以后没再更新过的才写"新建"；改过的分不出，写中性的
    const at = "2026-11-19T01:00:00.000Z";
    expect(viaWords({ createdBy: "user", createdAt: at, updatedAt: at })).toEqual({ prefix: "经", suffix: "新建" });
    expect(viaWords({ createdBy: "user", createdAt: at, updatedAt: "2026-11-19T02:00:00.000Z" })).toEqual({ prefix: "指令经", suffix: "写入" });
    expect(viaWords({ createdBy: "dot", createdAt: at, updatedAt: "2026-11-19T02:00:00.000Z" })).toEqual({ prefix: "经", suffix: "修改" });
    expect(missedText({ missedCount: 0, catchUp: "once" })).toBeNull();
    // 说法中性：平台停机、Dot 暂停时被下一次换掉的都算（审查 F-SC-2）
    expect(missedText({ missedCount: 3, catchUp: "skip" })).toBe(
      "有 3 次没送到 Dot：平台没在运行时到点的，或者 Dot 暂停、出错时还没收到就被下一次换掉的；平台没在运行时到点的，按设置跳过、没有补",
    );
    expect(missedText({ missedCount: 1, catchUp: "once" })).not.toContain("跳过");
    expect(missedDotHint("paused")).toBe("Dot 现在暂停着，恢复后才会收到");
    expect(missedDotHint("idle")).toBeNull();
  });
});

describe("Dot 的申请（schedule_request，m5-spec 7.3）", () => {
  it("读出申请的内容；改了再批照申请预填，只带你改过的", () => {
    const r = scheduleRequest();
    const spec = scheduleRequestOf(r)!;
    expect(spec.title).toBe("工作日早上看 CI");
    expect(spec.catchUp).toBe("skip");
    expect(spec.nextRunsLocal).toHaveLength(3);
    const f = formFromRequest(r)!;
    expect(f).toMatchObject({ dotId: "dot_1", kind: "daily", times: ["09:00"], weekdays: [1, 2, 3, 4, 5], timezone: "Asia/Shanghai", catchUp: "skip" });
    expect(approveEdits(spec, f)).toBeUndefined();
    expect(approveEdits(spec, { ...f, instruction: "只看，不修" })).toEqual({ instruction: "只看，不修" });
    expect(approveEdits(spec, { ...f, weekdays: [] })).toEqual({ schedule: { kind: "daily", times: ["09:00"] } });
    expect(scheduleRequestOf(request({ kind: "schedule_request", data: null }))).toBeNull();
  });

  it("拒绝的理由必填（网页这边要求；会告诉 Dot）", () => {
    const ui = responseUi(scheduleRequest());
    expect(ui.options.map((o) => o.id)).toEqual(["decline"]);
    expect(ui.textLabel).toBe("拒绝的理由（必填，会告诉 Dot）");
    expect(requestSummary(scheduleRequest())).toBe("等你批准定时任务");
  });

  it("收件箱里的卡片：完整的指令、时间的说法、接下来 3 次、粗估、Dot 写的理由；批准、改了再批、拒绝", () => {
    const r = scheduleRequest();
    const out = ssr((qc) => {
      qc.setQueryData(qk.dots(), { items: [dot({ name: "前后端管家" })], nextCursor: null });
      qc.setQueryData(qk.requests({ status: "pending" }), { items: [r], nextCursor: null });
      qc.setQueryData(qk.schedulePreview({ dotId: "dot_1", schedule: REQ_SCHEDULE, timezone: "Asia/Shanghai" }), okPreview({ runsPer30Days: 22 }));
    })(createElement(RequestCard, { request: r }));
    expect(out).toContain("申请定时任务「工作日早上看 CI」");
    expect(out).toContain("前后端管家");
    expect(out).toContain("第二行：别动 main。");
    expect(out).toContain("每周一、二、三、四、五 09:00（Asia/Shanghai）");
    // 接下来几次用服务端现在算的（审查 F-SC-4），不用申请时算的
    expect(out).toContain("2026-11-20 09:00");
    expect(out).toContain("2026-11-21 09:00");
    expect(out).not.toContain("2026-11-24 09:00");
    expect(out).toContain("30 天约 22 次，粗估每次 $0.12、30 天 $3.60");
    expect(out).toContain("粗估，不是账单");
    expect(out).toContain("Dot 写的");
    expect(out).toContain("跳过");
    expect(out).toMatch(/<button[^>]*>批准<\/button>/);
    expect(out).toContain('href="#/schedules/new?request=req_s1"');
    expect(out).toContain("改了再批");
    expect(out).toMatch(/<button[^>]*>拒绝<\/button>/);
    // 正文（理由）不在卡片上另写一遍
    expect(out.split("省得你来叫我").length - 1).toBe(1);
  });

  it("申请放久了：现在算不出来（一次性的时间已经过去）时写原因和下一步，批准置灰；还没算出来时申请里过去的时间标灰（审查 F-SC-4）", () => {
    const once: Schedule = { kind: "once", at: "2020-01-02T09:00" };
    const r = scheduleRequest({
      data: { ...(scheduleRequest().data as Record<string, unknown>), schedule: once, when: "2020-01-02 09:00 一次", nextRuns: ["2020-01-02T01:00:00.000Z"], nextRunsLocal: ["2020-01-02 09:00"] },
    });
    const out = ssr((qc) => {
      qc.setQueryData(qk.dots(), { items: [dot({ name: "前后端管家" })], nextCursor: null });
      qc.setQueryData(qk.schedulePreview({ dotId: "dot_1", schedule: once, timezone: "Asia/Shanghai" }), { ok: false, reason: "时间 2020-01-02 09:00 已经过去了", timezone: "Asia/Shanghai" });
    })(createElement(RequestCard, { request: r }));
    expect(out).toContain("照申请这样批不了：时间 2020-01-02 09:00 已经过去了。点“改了再批”改一下，或者拒绝。");
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>批准<\/button>/);
    expect(out).toContain('<a class="btn btn-primary" href="#/schedules/new?request=req_s1"');
    expect(out).toContain('<li class="num-tab muted">2020-01-02 09:00<span class="muted">（已经过去了）</span></li>');
    expect(scheduleRequestBlocked(undefined)).toBeNull();
    expect(upcomingRuns({ nextRuns: ["2020-01-02T01:00:00.000Z"], nextRunsLocal: ["2020-01-02 09:00"] }, undefined, new Date("2020-01-01T00:00:00Z"))[0]!.past).toBe(false);
  });

  it("处理过的申请：不再算粗估，没有按钮", () => {
    const r = scheduleRequest({ status: "answered", answeredAt: "2026-11-19T02:00:00.000Z", resolvedAt: "2026-11-19T02:00:00.000Z" });
    const out = ssr()(createElement(RequestCard, { request: r }));
    expect(out).toContain("工作日早上看 CI");
    expect(out).not.toContain("改了再批");
    expect(out).not.toContain("正在算");
  });
});

describe("定时任务页（m5-spec 7、11.2）", () => {
  it("路由：#/schedules、按 Dot 筛选、新建、改了再批", () => {
    expect(parseHash("#/schedules")).toEqual({ page: "schedules", scheduleId: null, filter: {} });
    expect(parseHash("#/schedules?dot=dot_1")).toEqual({ page: "schedules", scheduleId: null, filter: { dotId: "dot_1" } });
    expect(parseHash("#/schedules/sch_1")).toEqual({ page: "schedules", scheduleId: "sch_1", filter: {} });
    expect(parseHash("#/schedules/new?request=req_9")).toEqual({ page: "schedules", scheduleId: null, filter: {}, creating: true, requestId: "req_9" });
    expect(links.approveSchedule("req_9")).toBe("#/schedules/new?request=req_9");
    expect(links.newSchedule({ dotId: "dot_1" })).toBe("#/schedules/new?dot=dot_1");
  });

  it("列表：生效中的在前；时间的说法、下一次、错过几次；经外部程序建的写'经「名字」新建'；按 Dot 筛选", () => {
    const rows = [
      scheduleRow({ id: "sch_2", title: "周报", status: "paused", missedCount: 2, nextRunAt: null, nextRunLocal: null }),
      scheduleRow({ viaTokenId: "tok_1" }),
      scheduleRow({ id: "sch_4", title: "后来改过的", status: "paused", viaTokenId: "tok_1", updatedAt: "2026-11-21T00:00:00.000Z" }),
      scheduleRow({ id: "sch_3", title: "删了的", status: "deleted" }),
    ];
    const out = ssr((qc) => {
      qc.setQueryData(qk.dots(), { items: [dot({ name: "前后端管家" })], nextCursor: null });
      qc.setQueryData(qk.apiTokens(), { items: [tokenView({ name: "CI 脚本" })], nextCursor: null });
      qc.setQueryData(qk.scheduleList({}), { items: rows, nextCursor: null });
    })(createElement(SchedulesPage, { route: { page: "schedules", scheduleId: null, filter: {} } }));
    expect(out).toContain("新建定时任务");
    expect(out).toContain('href="#/schedules/new"');
    expect(out).toContain("全部 Dot");
    expect(out).toContain("1 个生效中");
    expect(out).toContain("经「CI 脚本」新建");
    expect(out).toContain("指令经「CI 脚本」写入");
    expect(out).toContain("前后端管家 · 每周一、二、三、四、五 09:00（Asia/Shanghai） · 下一次 2026-11-20 09:00");
    expect(out).toContain("错过 2 次");
    expect(out).not.toContain("删了的");
    expect(out.indexOf("每天早上看一眼 CI")).toBeLessThan(out.indexOf("周报"));
    expect(out).toContain('href="#/schedules/sch_1"');
  });

  it("没有定时任务时指到新建（带着筛选的 Dot）", () => {
    const out = ssr((qc) => qc.setQueryData(qk.scheduleList({ dotId: "dot_1" }), emptyPage))(
      createElement(SchedulesPage, { route: { page: "schedules", scheduleId: null, filter: { dotId: "dot_1" } } }),
    );
    expect(out).toContain("这个 Dot 还没有定时任务");
    expect(out).toContain('href="#/schedules/new?dot=dot_1"');
  });

  it("详情：概况、来历、错过几次、暂停的能恢复和删除，下面是改的表单（照原样预填）", () => {
    const t = scheduleRow({ status: "paused", missedCount: 2, firedCount: 5, lastFiredAt: "2026-11-18T01:00:00.000Z", createdBy: "dot", author: "dot", requestId: "req_1" });
    const out = ssr((qc) => {
      qc.setQueryData(qk.dots(), { items: [dot({ name: "前后端管家", status: "paused" })], nextCursor: null });
      qc.setQueryData(qk.scheduleList({}), { items: [t], nextCursor: null });
    })(createElement(SchedulesPage, { route: { page: "schedules", scheduleId: "sch_1", filter: {} } }));
    expect(out).toContain("每天早上看一眼 CI");
    expect(out).toContain("暂停着");
    expect(out).toContain("5 次");
    expect(out).toContain("有 2 次没送到 Dot");
    // Dot 暂停着：提示去恢复（审查 F-SC-2）
    expect(out).toContain("Dot 现在暂停着，恢复后才会收到");
    expect(out).toContain("Dot 申请、你批准的");
    expect(out).toMatch(/<button[^>]*>恢复<\/button>/);
    expect(out).toContain("删除");
    expect(out).not.toMatch(/>暂停<\/button>/);
    expect(out).toContain("还没有改动");
    expect(out).toContain("看一下昨晚的 CI 有没有挂");
    expect(out).toContain('value="09:00"');
  });

  it("详情：没有这个定时任务", () => {
    const out = ssr((qc) => qc.setQueryData(qk.scheduleList({}), emptyPage))(
      createElement(SchedulesPage, { route: { page: "schedules", scheduleId: "sch_x", filter: {} } }),
    );
    expect(out).toContain("没有这个定时任务");
  });

  it("新建：预选筛选的 Dot；三种时间写法；预览列出接下来 3 次，任务时区一列、这个浏览器一列，还有粗估", () => {
    const input = { schedule: { kind: "daily" as const, times: ["09:00"] }, dotId: "dot_1" };
    const out = ssr((qc) => {
      qc.setQueryData(qk.dots(), { items: [dot({ name: "前后端管家" })], nextCursor: null });
      qc.setQueryData(qk.schedulePreview(input), okPreview());
    })(createElement(SchedulesPage, { route: { page: "schedules", scheduleId: null, filter: { dotId: "dot_1" }, creating: true } }));
    expect(out).toMatch(/<option value="dot_1" selected="">前后端管家<\/option>/);
    for (const k of ["一次", "每隔一段时间", "每天几点"]) expect(out).toContain(k);
    expect(out).toContain("工作日");
    expect(out).toContain("任务的时区（Asia/Shanghai）");
    expect(out).toContain("这个浏览器（");
    expect(out).toContain("2026-11-22 09:00");
    expect(out).toContain("30 天约 30 次，粗估每次 $0.12、30 天 $3.60");
    expect(out).toContain("粗估：按 Dot 现在约 4 万 token 的上下文");
    expect(out).toContain("错过了：补跑一次");
    expect(out).toContain("建好");
  });

  it("预览：写法不对时写出服务端给的正确写法", () => {
    const input = { schedule: { kind: "daily" as const, times: ["09:00"] }, dotId: "dot_1" };
    const out = ssr((qc) => qc.setQueryData(qk.schedulePreview(input), { ok: false, reason: "时区写错了，比如 Asia/Shanghai", timezone: "" }))(
      createElement(SchedulesPage, { route: { page: "schedules", scheduleId: null, filter: { dotId: "dot_1" }, creating: true } }),
    );
    expect(out).toContain("时区写错了，比如 Asia/Shanghai");
  });

  it("改了再批：照申请预填，写出 Dot 的理由（标明是 Dot 写的），提交按钮是'批准'；申请不在了给提示", () => {
    const r = scheduleRequest();
    const route = { page: "schedules" as const, scheduleId: null, filter: {}, creating: true as const, requestId: "req_s1" };
    const out = ssr((qc) => {
      qc.setQueryData(qk.dots(), { items: [dot({ name: "前后端管家" })], nextCursor: null });
      qc.setQueryData(qk.requests({ status: "pending" }), { items: [r], nextCursor: null });
    })(createElement(SchedulesPage, { route }));
    expect(out).toContain("改了再批");
    expect(out).toContain("「前后端管家」申请的定时任务");
    expect(out).toContain("它的理由（Dot 写的）");
    expect(out).toContain('value="工作日早上看 CI"');
    expect(out).toContain("第二行：别动 main。");
    expect(out).toMatch(/<button[^>]*type="submit"[^>]*>批准<\/button>/);
    const gone = ssr()(createElement(SchedulesPage, { route }));
    expect(gone).toContain("这条申请已经处理过或者不在了");
  });
});

describe("设置里的定时任务一组（审查 F-SC-1）", () => {
  it("有地址，能改最小间隔（15～1440）和每个 Dot 最多几个；表单的提示指到这里", () => {
    expect(parseHash(links.settings("schedules"))).toEqual({ page: "settings", section: "schedules", itemId: null });
    const out = ssr()(createElement(SchedulesSettings));
    expect(out).toContain("最小间隔");
    expect(out).toContain("15～1440 分钟");
    expect(out).toContain("每个 Dot 最多");
    expect(out).toContain('value="60"');
    expect(out).toContain('value="10"');
    const form = ssr()(createElement(SchedulesPage, { route: { page: "schedules", scheduleId: null, filter: {}, creating: true } }));
    expect(form).not.toContain("设置里可以改）");
  });
});

describe("改定时任务的表单（审查 F-SC-5、F-SC-6）", () => {
  it("任务在别处变了：没改过表单的换成新的；改过的不动，标出来；只是触发了（表单里的几项没变）的什么都不做", () => {
    const t = scheduleRow();
    const a = formFromTask(t);
    const s0 = { f: a, base: a, seen: JSON.stringify(a), stale: false };
    // 触发：seq、nextRunAt 变了，表单里的几项一样
    expect(syncEditForm(s0, formFromTask({ ...t, seq: t.seq + 1, nextRunAt: "2026-11-21T01:00:00.000Z" }))).toBe(s0);
    const b = formFromTask({ ...t, title: "别处改的标题" });
    expect(syncEditForm(s0, b)).toEqual({ f: b, base: b, seen: JSON.stringify(b), stale: false });
    const dirty = { ...s0, f: { ...a, instruction: "我正在改" } };
    const next = syncEditForm(dirty, b);
    expect(next.stale).toBe(true);
    expect(next.f.instruction).toBe("我正在改");
    expect(next.base).toBe(a);
    expect(STALE_EDIT_NOTE).toContain("重新载入");
  });

  it("改 Dot 写的任务的指令：提示改了以后算你写的、Dot 不能撤销；没改指令、你写的任务不提示", () => {
    const t = scheduleRow({ author: "dot", createdBy: "dot", requestId: "req_1" });
    const render = (task: typeof t, instruction: string) =>
      ssr()(createElement(ScheduleForm, { mode: { kind: "edit", task }, initial: { ...formFromTask(task), instruction }, cancelHref: "#/schedules" }));
    expect(render(t, "改过的指令")).toContain(DOT_INSTRUCTION_EDIT_NOTE);
    expect(render(t, t.instruction)).not.toContain(DOT_INSTRUCTION_EDIT_NOTE);
    expect(render(scheduleRow(), "改过的指令")).not.toContain(DOT_INSTRUCTION_EDIT_NOTE);
  });
});

describe("列表一行的“下一次”（审查 F-SC-8）", () => {
  it("任务时区和这个浏览器不一样时附上时区；一样时不重复写", () => {
    const t = scheduleRow({ describe: "每隔 2 小时", timezone: "Asia/Shanghai" });
    expect(rowSub(t, "前后端管家", "Europe/Berlin")).toBe("前后端管家 · 每隔 2 小时 · 下一次 2026-11-20 09:00（Asia/Shanghai）");
    expect(rowSub(t, "前后端管家", "Asia/Shanghai")).toBe("前后端管家 · 每隔 2 小时 · 下一次 2026-11-20 09:00");
  });
});
