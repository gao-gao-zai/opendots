// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，任务单截止时间填"多长时间"（m5-spec 6.7、11.2）：提交时换成带时区的截止时间（work_order.create 的 deadline）。
// 没有改截止时间的命令、网页也没有新建任务单的入口，所以只测换算和表单字段本身。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { DeadlineField } from "./pages/work-orders/DeadlineField.tsx";
import { EMPTY_DEADLINE, deadlineIssue, deadlinePreview, deadlineValue, durationMs, withOffset } from "./pages/work-orders/deadline.ts";
import type { DeadlineFormState } from "./pages/work-orders/deadline.ts";
import { ssr } from "./test/ssr.ts";

const TZ_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
const now = new Date(Date.UTC(2026, 10, 19, 13, 30, 0));
const f = (over: Partial<DeadlineFormState>): DeadlineFormState => ({ ...EMPTY_DEADLINE, ...over });

describe("换算", () => {
  it("带时区偏移的写法：东八区、西五区、UTC、半小时的时区", () => {
    expect(withOffset(now, -480)).toBe("2026-11-19T21:30:00+08:00");
    expect(withOffset(now, 300)).toBe("2026-11-19T08:30:00-05:00");
    expect(withOffset(now, 0)).toBe("2026-11-19T13:30:00+00:00");
    expect(withOffset(now, -330)).toBe("2026-11-19T19:00:00+05:30");
    // 不指定时用这个浏览器（测试机）的时区，写法照样带偏移，指的是同一刻
    expect(withOffset(now)).toMatch(TZ_ISO);
    expect(Date.parse(withOffset(now))).toBe(now.getTime());
  });

  it("多长时间：分钟、小时、天；0、负数、没填不行", () => {
    expect(durationMs(90, "minutes")).toBe(90 * 60_000);
    expect(durationMs(1.5, "hours")).toBe(90 * 60_000);
    expect(durationMs(3, "days")).toBe(3 * 86_400_000);
    expect(durationMs(0, "days")).toBeNull();
    expect(durationMs(-1, "hours")).toBeNull();
    expect(durationMs(null, "hours")).toBeNull();
  });

  it("提交时：多长时间按提交那一刻加上去，写成带时区的时间；不设是 null；没填好是 undefined", () => {
    const v = deadlineValue(f({ mode: "within", amount: 3, unit: "days" }), now);
    expect(v).toMatch(TZ_ISO);
    expect(Date.parse(v as string)).toBe(now.getTime() + 3 * 86_400_000);
    const later = new Date(now.getTime() + 60_000);
    expect(Date.parse(deadlineValue(f({ mode: "within", amount: 2, unit: "hours" }), later) as string)).toBe(later.getTime() + 2 * 3_600_000);
    expect(deadlineValue(f({ mode: "none" }), now)).toBeNull();
    expect(deadlineValue(f({ mode: "within", amount: null }), now)).toBeUndefined();
  });

  it("到某个时间：按这个浏览器的时区解释，写成带时区的时间；过了的不行", () => {
    const base = new Date(2026, 10, 19, 10, 0);
    const v = deadlineValue(f({ mode: "at", at: "2026-11-20T09:30" }), base);
    expect(v).toMatch(TZ_ISO);
    expect(Date.parse(v as string)).toBe(new Date(2026, 10, 20, 9, 30).getTime());
    expect(deadlineIssue(f({ mode: "at", at: "2026-11-18T09:30" }), base)).toBe("截止时间已经过了");
    expect(deadlineIssue(f({ mode: "at", at: "" }), base)).toBe("选一个日期和时间");
    expect(deadlineValue(f({ mode: "at", at: "2026-11-18T09:30" }), base)).toBeUndefined();
  });

  it("最短 5 分钟、最长一年", () => {
    expect(deadlineIssue(f({ mode: "within", amount: 2, unit: "minutes" }), now)).toBe("最短 5 分钟");
    expect(deadlineIssue(f({ mode: "within", amount: 400, unit: "days" }), now)).toBe("最长一年");
    expect(deadlineIssue(f({ mode: "within", amount: 5, unit: "minutes" }), now)).toBeNull();
    expect(deadlineIssue(f({ mode: "within", amount: 0, unit: "days" }), now)).toBe("填多长时间（大于 0）");
  });

  it("预览：写换算出来的时间（按指定时区），多长时间的写从提交时算", () => {
    expect(deadlinePreview(f({ mode: "within", amount: 3, unit: "days" }), now, "Asia/Shanghai")).toBe("从提交时算，截止在 2026-11-22 21:30 周日 前后");
    expect(deadlinePreview(f({ mode: "none" }), now)).toBe("不设截止时间");
    expect(deadlinePreview(f({ mode: "within", amount: null }), now)).toBeNull();
  });
});

describe("表单字段", () => {
  it("三种写法；多长时间有数和单位，下面写截止在什么时候", () => {
    const out = ssr()(createElement(DeadlineField, { value: f({ mode: "within", amount: 3, unit: "days" }), onChange: () => {}, now }));
    expect(out).toContain('role="radiogroup" aria-label="截止时间的写法"');
    expect(out).toContain(">不设</button>");
    expect(out).toContain(">到某个时间</button>");
    expect(out).toContain(">多长时间</button>");
    expect(out).toContain('aria-label="多长时间"');
    expect(out).toContain('<option value="days" selected="">天</option>');
    expect(out).toContain("从提交时算，截止在 ");
    expect(out).not.toContain("days</");
  });

  it("到某个时间：日期时间框；过了的写出来", () => {
    const base = new Date(2026, 10, 19, 10, 0);
    const out = ssr()(createElement(DeadlineField, { value: f({ mode: "at", at: "2026-11-18T09:30" }), onChange: () => {}, now: base }));
    expect(out).toContain('type="datetime-local"');
    expect(out).toContain("截止时间已经过了");
  });
});
