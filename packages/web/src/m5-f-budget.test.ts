// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，预算（m5-spec 6.3～6.6、6.8、11.2）：设置 → 预算（runaway.dailyCostUsd 和 budget.*、说明、两个开关、
// 本月到现在），Dot 表单里每天、每月的上限（跟设置 / 不设 / 自己定，dot.update 的 budget 只带改过的项）。
// 服务端渲染跑一遍（node 环境），数据事先放进查询缓存。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { DEFAULT_SETTINGS, Settings } from "@opendots/contracts";
import { qk } from "./api/keys.ts";
import type { CostsByDot } from "./api/costs.ts";
import { DotForm } from "./pages/dots/DotForm.tsx";
import { capIssue, capOf, dotBudgetOf, dotCapSummary, inheritLabel } from "./pages/dots/dotBudget.ts";
import { EMPTY_DOT_FORM, dotCreateBody, dotFormIssues, dotUpdateBody, formFromDot } from "./pages/dots/dotForm.ts";
import { BUDGET_NOTES, BudgetSettings } from "./pages/settings/BudgetSettings.tsx";
import { SettingsPage } from "./pages/settings/SettingsPage.tsx";
import { BUDGET_GROUPS, SETTING_GROUPS, settingsPatch, setPath } from "./pages/settings/settingsForm.ts";
import { dot } from "./test/fixtures.ts";
import { emptyPage, ssr } from "./test/ssr.ts";

const withCaps = Settings.parse({ ...DEFAULT_SETTINGS, runaway: { ...DEFAULT_SETTINGS.runaway, dailyCostUsd: 5 }, budget: { ...DEFAULT_SETTINGS.budget, dotMonthlyUsd: 50 } });

describe("Dot 的花费上限（m5-spec 6.4）", () => {
  it("三选一：跟设置、不设、自己定；自己定的金额至少 $0.01", () => {
    expect(capOf({ kind: "inherit", usd: 3 })).toEqual({ kind: "inherit" });
    expect(capOf({ kind: "usd", usd: 3 })).toEqual({ kind: "usd", usd: 3 });
    expect(capOf({ kind: "usd", usd: null })).toBeNull();
    expect(capIssue({ kind: "usd", usd: null }, "daily")).toContain("每天的上限：填一个金额");
    expect(capIssue({ kind: "usd", usd: 0.001 }, "monthly")).toBe("每月的上限：至少 $0.01");
    expect(capIssue({ kind: "none", usd: null }, "daily")).toBeNull();
  });

  it("跟设置时写出设置里的值：每天是 runaway.dailyCostUsd，每月是 budget.dotMonthlyUsd", () => {
    expect(inheritLabel(withCaps, "daily")).toBe("跟设置（$5.00）");
    expect(inheritLabel(withCaps, "monthly")).toBe("跟设置（$50.00）");
    expect(inheritLabel(DEFAULT_SETTINGS, "daily")).toBe("跟设置（不设）");
    expect(inheritLabel(undefined, "daily")).toBe("跟设置");
    const d = dot({ budget: { daily: { kind: "usd", usd: 2 }, monthly: { kind: "inherit" } } });
    expect(dotCapSummary(d, withCaps)).toBe("每天 $2.00 · 每月 $50.00（跟设置）");
    expect(dotCapSummary(dot({ budget: { daily: { kind: "none" }, monthly: { kind: "none" } } }), withCaps)).toBe("每天 不设 · 每月 不设");
  });

  it("老数据没有 budget：两项都跟设置；表单原样写回时不带 budget", () => {
    const old = dot();
    delete (old as Partial<typeof old>).budget;
    expect(dotBudgetOf(old)).toEqual({ daily: { kind: "inherit" }, monthly: { kind: "inherit" } });
    expect(dotUpdateBody(old, formFromDot(old))).toBeNull();
  });

  it("修改时只带改过的那一项；自己定没填好的不带，并提示", () => {
    const d = dot({ budget: { daily: { kind: "usd", usd: 2 }, monthly: { kind: "inherit" } } });
    const f = formFromDot(d);
    expect(f.dailyCap).toEqual({ kind: "usd", usd: 2 });
    expect(dotUpdateBody(d, { ...f, monthlyCap: { kind: "none", usd: null } })).toEqual({ budget: { monthly: { kind: "none" } } });
    expect(dotUpdateBody(d, { ...f, dailyCap: { kind: "usd", usd: 3 } })).toEqual({ budget: { daily: { kind: "usd", usd: 3 } } });
    const blank = { ...f, dailyCap: { kind: "usd" as const, usd: null } };
    expect(dotUpdateBody(d, blank)).toBeNull();
    expect(dotFormIssues(blank, 15, d).map((x) => x.field)).toContain("dailyCap");
  });

  it("新建时跟设置的不带；设了的带上", () => {
    const base = { ...EMPTY_DOT_FORM, name: "前端", modelId: "m" };
    expect(dotCreateBody(base).budget).toBeUndefined();
    expect(dotCreateBody({ ...base, monthlyCap: { kind: "usd", usd: 30 } }).budget).toEqual({ monthly: { kind: "usd", usd: 30 } });
  });

  it("Dot 表单里有'花费上限'一节：跟设置写出设置里的值、自己定的显示金额框，指到设置的预算", () => {
    const d = dot({ budget: { daily: { kind: "inherit" }, monthly: { kind: "usd", usd: 40 } } });
    const out = ssr((qc) => {
      qc.setQueryData(qk.settings(), withCaps);
      qc.setQueryData(qk.projects(), emptyPage);
      qc.setQueryData(qk.runtimes(), { items: [] });
    })(createElement(DotForm, { dot: d }));
    expect(out).toContain("花费上限");
    expect(out).toContain("跟设置（$5.00）");
    expect(out).toContain('aria-label="每月的花费上限（美元）"');
    expect(out).toContain("40.00");
    expect(out).toContain("走订阅额度、登录方式不明、单价未知的不计入");
    expect(out).toContain('href="#/settings/budget"');
  });
});

describe("设置 → 预算（m5-spec 6.4～6.6、11.2）", () => {
  it("每个 Dot 的日上限沿用 runaway.dailyCostUsd，从'常规'挪到'预算'；budget.* 都在这里", () => {
    const paths = BUDGET_GROUPS.flatMap((g) => g.fields.map((f) => f.path));
    expect(paths).toEqual(["runaway.dailyCostUsd", "budget.dotMonthlyUsd", "budget.totalDailyUsd", "budget.totalMonthlyUsd", "budget.warnPercent"]);
    expect(SETTING_GROUPS.flatMap((g) => g.fields.map((f) => f.path))).not.toContain("runaway.dailyCostUsd");
    // 保存时带的是整段 budget（PATCH /settings 只带改过的整段）
    expect(settingsPatch(DEFAULT_SETTINGS, setPath(DEFAULT_SETTINGS, "budget.totalMonthlyUsd", 100))).toEqual({
      budget: { ...DEFAULT_SETTINGS.budget, totalMonthlyUsd: 100 },
    });
  });

  it("页面：说明（单价未知、订阅不计入，本地时区）、上限、提醒线、两个开关、放行；本月到现在每个 Dot 花了多少和上限", () => {
    const costs: CostsByDot = {
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-12-01T00:00:00.000Z",
      groupBy: "dot",
      totalUsd: 12.5,
      unpricedAgentTurns: 2,
      items: [
        { dotId: "dot_1", name: "前端", self: 10, info: 0.5, agents: 2, totalUsd: 12.5 },
        { dotId: null, name: null, self: 0, info: 0, agents: 0, totalUsd: 0 },
      ],
    };
    const out = ssr((qc) => {
      qc.setQueryData(qk.settings(), withCaps);
      qc.setQueryData(qk.dots(), { items: [dot({ name: "前端" })], nextCursor: null });
      qc.setQueryData(qk.costs({ groupBy: "dot" }), costs);
    })(createElement(BudgetSettings));
    for (const n of BUDGET_NOTES) expect(out).toContain(n);
    expect(out).toContain("单价未知的花费不计入上限");
    expect(out).toContain("走订阅额度、登录方式不明的也不计入");
    expect(out).toContain("按平台进程的本地时区算");
    expect(out).toContain("每个 Dot 的上限");
    expect(out).toContain("平台总的上限");
    expect(out).toContain("到上限的百分之几时提醒");
    expect(out).toContain("打断正在跑的有计量的 Agent");
    expect(out).toContain("下一个周期自动恢复");
    expect(out).toContain("“今天放行”或“本月放行”");
    expect(out).toContain("平台总的 $12.50");
    expect(out).toContain("本月有 2 轮 Agent 单价未知");
    expect(out).toContain("每天 $5.00（跟设置） · 每月 $50.00（跟设置）");
    expect(out).toContain('href="#/settings/dots/dot_1"');
    expect(out).not.toContain("你直接派的 Agent");
  });

  it("左边一列有'预算'", () => {
    const out = ssr()(createElement(SettingsPage, { route: { page: "settings", section: "budget", itemId: null } }));
    expect(out).toContain('href="#/settings/budget"');
    expect(out).toMatch(/aria-current="page"[^>]*>预算</);
  });
});
