// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { PlatformQuota, QuotaOverview, QuotaWindow } from "@opendots/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { qk } from "../../api/keys.ts";
import { ReadOnlyContext } from "../../lib/readOnly.ts";
import { ssr } from "../../test/ssr.ts";
import { SettingsPage } from "./SettingsPage.tsx";
import { QuotaCard } from "../../components/quotas/QuotaCard.tsx";
import { QuotasSettings } from "./QuotasSettings.tsx";
import { quotaAmount } from "../../components/quotas/quotaView.ts";

const at = "2026-12-29T12:00:00Z";
const window: QuotaWindow = { label: "每周", remaining: 0, unit: "percent", resetsAt: at };
const item: PlatformQuota = { id: "runtime:codex", name: "工作账号", kind: "runtime", platform: "Codex", status: "ok", source: "reported", at, detail: "上游报告", windows: [window], limitedUntil: null, refreshable: true };
const overview: QuotaOverview = { at, refreshing: false, automatic: false, intervalSeconds: 600, items: [item] };
const render = (value = overview) => ssr(qc => qc.setQueryData(qk.quotas(), value));

describe("额度显示", () => {
  it("区分真实零、缺失、无效和明确不限量", () => {
    expect(quotaAmount(window)).toBe("0%");
    expect(quotaAmount({ ...window, unit: "CNY", remaining: -0.004 })).toBe("-0.004 元");
    for (const remaining of [null, NaN, Infinity, -1]) expect(quotaAmount({ ...window, remaining })).toBe("未知");
    expect(quotaAmount({ ...window, remaining: null, unlimited: true })).toBe("不限量");
    expect(quotaAmount({ ...window, unit: "USD", remaining: 12.5 })).toBe("12.5 美元");
  });
  it("多窗口独立显示单位和重置时间，过期值明确标作历史且不画当前进度", () => {
    const html = renderToStaticMarkup(<QuotaCard item={{ ...item, status: "stale", windows: [window, { ...window, label: "余额", remaining: 3, unit: "CNY" }] }} busy={false} refreshing={false} onRefresh={() => {}} />);
    expect(html).toContain("快照已过期");
    expect(html).toContain("上次剩余");
    expect(html).toContain("当前剩余额度待核实");
    expect(html).toContain("3 元");
    expect(html).not.toContain("<progress");
  });
  it("所有未知状态均不把未获取的数据渲染成零", () => {
    for (const status of ["unsupported", "waiting", "unavailable", "disabled", "error"] as const) {
      const html = renderToStaticMarkup(<QuotaCard item={{ ...item, status, windows: [], at: null, refreshable: false }} busy={false} refreshing={false} onRefresh={() => {}} />);
      expect(html).toContain("剩余额度未知");
      expect(html).not.toContain("0%");
      expect(html).not.toContain("刷新额度");
    }
  });
  it("只读时可以重读快照，主动刷新与自动开关禁用", () => {
    const html = render()(<ReadOnlyContext.Provider value={true}><QuotasSettings /></ReadOnlyContext.Provider>);
    expect(html).toMatch(/<button[^>]*>重读快照<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>重读快照<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>刷新全部额度<\/button>/);
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"[^>]*disabled/);
    expect(html).toContain("关闭页面后仍会继续");
  });
  it("设置导航与预算相邻，保留空列表指引", () => {
    const html = render({ ...overview, items: [] })(<SettingsPage route={{ page: "settings", section: "quotas", itemId: null }} />);
    expect(html.indexOf('href="#/settings/budget"')).toBeLessThan(html.indexOf('href="#/settings/quotas"'));
    expect(html).toContain("服务就绪后请重读快照");
    const locked = render({ ...overview, items: [] })(<ReadOnlyContext.Provider value={true}><QuotasSettings /></ReadOnlyContext.Provider>);
    expect(locked).toContain("解锁后可查看额度快照");
    expect(locked).not.toContain("服务就绪后请重读快照");
    expect(html).toContain('href="#/settings/quotas" class="is-active"');
  });
});
