// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { PlatformQuota, QuotaOverview, QuotaWindow } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import { ssr } from "../../test/ssr.ts";
import { DotQuota, quotaPreview } from "./DotQuota.tsx";

const at = "2026-12-29T12:00:00Z";
const weekly: QuotaWindow = { label: "每周", remaining: 57, unit: "percent", resetsAt: null };
const short = { ...weekly, label: "5 小时", remaining: 0 };
const item: PlatformQuota = { id: "a", name: "共享账户", kind: "runtime", platform: "Codex", status: "ok",
  source: "reported", at, detail: "会话上报", windows: [weekly, short], limitedUntil: null, refreshable: true };
const overview: QuotaOverview = { at, refreshing: false, automatic: false, intervalSeconds: 600,
  items: [item, { ...item, id: "b", windows: [weekly] }], currentId: "b" };

describe("Dot 顶栏额度", () => {
  it("使用服务端关联，切换 Dot 或无关联时不使用同名条目的余额", () => {
    const render = ssr(qc => {
      qc.setQueryData(qk.quotas(), overview);
      qc.setQueryData(qk.dotQuotas("one"), overview);
      qc.setQueryData(qk.dotQuotas("two"), { ...overview, currentId: "a" });
      qc.setQueryData(qk.dotQuotas("none"), { ...overview, currentId: null });
    });
    expect(render(<DotQuota dotId="one" />)).toContain("每周 剩余 57%");
    expect(render(<DotQuota dotId="two" />)).toContain("5 小时 剩余 0%");
    for (const id of ["none", "new"]) expect(render(<DotQuota dotId={id} />)).not.toContain("%");
  });

  it("过期、失败、等待和受限时不把保留的快照当成当前剩余额度", () => {
    for (const status of ["stale", "error", "unavailable", "waiting", "disabled", "unsupported"] as const) {
      expect(quotaPreview({ ...item, status }).amount).toBeUndefined();
    }
    expect(quotaPreview({ ...item, limitedUntil: at })).toEqual({ label: "额度受限" });
    expect(quotaPreview({ ...item, windows: [{ ...weekly, remaining: null }] })).toEqual({ label: "额度未知" });
  });

  it("金额不换算，密钥无限不代表账户无限", () => {
    const key: QuotaWindow = { ...weekly, label: "密钥", remaining: null, unlimited: true, unit: "USD" };
    const balance: QuotaWindow = { ...weekly, label: "余额", remaining: 2.5, unit: "USD" };
    expect(quotaPreview({ ...item, windows: [key, balance] })).toMatchObject({ label: "余额", amount: "2.5 美元" });
    expect(quotaPreview({ ...item, windows: [key, { ...balance, remaining: null }] }).amount).toBeUndefined();
    expect(quotaPreview({ ...item, windows: [key] })).toMatchObject({ label: "密钥", amount: "不限量" });
  });
});
