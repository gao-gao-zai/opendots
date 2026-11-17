// SPDX-License-Identifier: GPL-3.0-or-later
// 审查 api-1：settings.update 核对压缩和记忆设置的范围和相互关系（contracts 的 compactionSettingsProblems）。
import { describe, expect, it } from "vitest";
import { COMPACTION_SETTING_RANGES, DEFAULT_SETTINGS, Settings, compactionSettingsProblems } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { CoreSim } from "../src/testing.ts";

function update(s: CoreSim, patch: Record<string, unknown>) {
  return s.try("user", { type: "settings.update", payload: { patch } });
}

describe("压缩和记忆设置的范围（审查 api-1）", () => {
  it("默认值都在范围里", () => {
    expect(compactionSettingsProblems(DEFAULT_SETTINGS)).toEqual([]);
    for (const r of COMPACTION_SETTING_RANGES) {
      const v = r.path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], DEFAULT_SETTINGS) as number;
      expect(v, r.path).toBeGreaterThanOrEqual(r.min);
      expect(v, r.path).toBeLessThanOrEqual(r.max);
    }
  });

  it("审查里试过的几种都拒绝，设置不变", () => {
    const s = new CoreSim();
    expect(update(s, { usage: { warnFraction: 0 } })).toEqual({
      ok: false,
      code: "bad_request",
      message: "设置不合法：压缩触发点的比例（usage.warnFraction）不能小于 0.05，现在是 0",
    });
    expect(update(s, { usage: { hardFraction: 0 } })).toMatchObject({ ok: false, message: "设置不合法：硬上限的比例（usage.hardFraction）不能小于 0.05，现在是 0" });
    // 审查补充：很小的比例、触发点的绝对值很小，和 0 一样每一轮都压缩
    expect(update(s, { usage: { warnFraction: 0.001 } })).toMatchObject({ ok: false, message: "设置不合法：压缩触发点的比例（usage.warnFraction）不能小于 0.05，现在是 0.001" });
    expect(update(s, { usage: { warnFraction: 0.8, warnAbsoluteTokens: 1 } })).toMatchObject({
      ok: false,
      message: "设置不合法：压缩触发点的绝对值（usage.warnAbsoluteTokens）不能小于 1000，现在是 1",
    });
    expect(update(s, { usage: { warnAbsoluteTokens: 100_000_000 } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(s, { usage: { warnFraction: 0.9, hardFraction: 0.1 } })).toMatchObject({
      ok: false,
      code: "bad_request",
      message: "设置不合法：硬上限的比例（usage.hardFraction，现在是 0.1）必须大于压缩触发点的比例（usage.warnFraction，现在是 0.9）",
    });
    expect(update(s, { usage: { warnFraction: 0.95 } })).toMatchObject({ ok: false, message: expect.stringContaining("必须大于压缩触发点的比例") });
    expect(update(s, { compaction: { reserveTokens: 10_000_000 } })).toMatchObject({ ok: false, message: "设置不合法：给摘要回复留的 token 数（compaction.reserveTokens）不能大于 65536，现在是 10000000" });
    expect(update(s, { compaction: { userMessagesMaxChars: 1_000_000 } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(s, { compaction: { summaryMaxChars: 10 } })).toMatchObject({ ok: false, message: expect.stringContaining("不能小于 1000") });
    expect(update(s, { memory: { indexMaxBytes: 10_000_000 } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.state.settings().usage).toEqual(DEFAULT_SETTINGS.usage);
    expect(s.state.settings().compaction).toEqual(DEFAULT_SETTINGS.compaction);
  });

  it("范围里的照常保存；两个比例一起改", () => {
    const s = new CoreSim();
    expect(update(s, { usage: { warnFraction: 0.3, hardFraction: 0.4 } })).toMatchObject({ ok: true });
    // 场景 78 用到的比例（约 0.08）、验收脚本用到的触发点（几千起）都在范围里
    expect(update(s, { usage: { warnFraction: 0.05, hardFraction: 0.08, warnAbsoluteTokens: 1000 } })).toMatchObject({ ok: true });
    expect(update(s, { usage: { warnFraction: 0.3, hardFraction: 0.4, warnAbsoluteTokens: 150_000 } })).toMatchObject({ ok: true });
    expect(update(s, { usage: { warnFraction: 1, hardFraction: 1 } })).toMatchObject({ ok: false });
    expect(update(s, { usage: { warnFraction: 0.99, hardFraction: 1 } })).toMatchObject({ ok: true });
    expect(update(s, { compaction: { keepRecentTokens: 1_000_000, reserveTokens: 1000, userMessagesMaxChars: 0 }, memory: { entryMaxChars: 10, profileMaxChars: 5, maxEntriesPerDot: 1 } })).toMatchObject({ ok: true });
    expect(s.state.settings().usage).toMatchObject({ warnFraction: 0.99, hardFraction: 1 });
  });

  it("已经存着的不合范围的旧值不挡别的修改；改成另一个不合范围的值照样拒绝", () => {
    const s = new CoreSim();
    // 旧版本存下的（当时只要求 0～1）：直接放进状态里，不经 settings.update
    const legacy = Settings.parse({ ...DEFAULT_SETTINGS, usage: { ...DEFAULT_SETTINGS.usage, warnFraction: 0.9, hardFraction: 0.5 } });
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    d.emit({ type: "settings.updated", payload: legacy });
    s.state.apply(d.output(), "cmd:test:legacy-settings", s.now);
    expect(compactionSettingsProblems(s.state.settings())).toHaveLength(1);
    expect(update(s, { patrol: { intervalMin: 20 } })).toMatchObject({ ok: true });
    expect(update(s, { usage: { hardFraction: 0.4 } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(s, { usage: { hardFraction: 0.95 } })).toMatchObject({ ok: true });
  });
});
