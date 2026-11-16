// SPDX-License-Identifier: GPL-3.0-or-later
// 第二轮审查 journey-1：settings.update 拒绝时说清是哪一项、为什么，不只回"设置不合法"。
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, Settings } from "@opendots/contracts";
import { settingsProblemText } from "../src/handlers/project.ts";
import { CoreSim } from "../src/testing.ts";

function update(patch: Record<string, unknown>) {
  const s = new CoreSim();
  return { s, out: s.try("user", { type: "settings.update", payload: { patch } }) };
}

function textOf(value: Record<string, unknown>): string {
  const r = Settings.safeParse({ ...DEFAULT_SETTINGS, ...value });
  if (r.success) throw new Error("期望不合法");
  return settingsProblemText(r.error.issues);
}

describe("settings.update 拒绝时的说明", () => {
  it("花费上限填 0：设置不合法：info.maxCostUsd 必须大于 0；设置不变", () => {
    const { s, out } = update({ info: { maxCostUsd: 0 } });
    expect(out).toEqual({ ok: false, code: "bad_request", message: "设置不合法：info.maxCostUsd 必须大于 0" });
    expect(s.state.settings().info.maxCostUsd).toBeNull();
    expect(update({ runaway: { dailyCostUsd: 0 } }).out).toMatchObject({ message: "设置不合法：runaway.dailyCostUsd 必须大于 0" });
  });

  it("审查里试过的几种：巡检间隔太小、限频填 0", () => {
    expect(update({ patrol: { intervalMin: 3 } }).out).toMatchObject({ code: "bad_request", message: "设置不合法：patrol.intervalMin 不能小于 5" });
    expect(update({ dots: { mailPerPairPerHour: 0 } }).out).toMatchObject({ message: "设置不合法：dots.mailPerPairPerHour 必须大于 0" });
  });

  it("类型不对、取值不在范围内、超过上限、数组里的字段", () => {
    expect(textOf({ dots: { ...DEFAULT_SETTINGS.dots, mailPerPairPerHour: 1.5 } })).toBe("设置不合法：dots.mailPerPairPerHour 必须是整数");
    expect(textOf({ dots: { ...DEFAULT_SETTINGS.dots, mailPerPairPerHour: "x" } })).toBe("设置不合法：dots.mailPerPairPerHour 必须是数字");
    expect(textOf({ info: { ...DEFAULT_SETTINGS.info, webRequiresApproval: "yes" } })).toBe("设置不合法：info.webRequiresApproval 必须是 true 或 false");
    expect(textOf({ usage: { ...DEFAULT_SETTINGS.usage, warnFraction: 2 } })).toBe("设置不合法：usage.warnFraction 不能大于 1");
    expect(textOf({ codex: { ...DEFAULT_SETTINGS.codex, windowsSandbox: "bad" } })).toBe("设置不合法：codex.windowsSandbox 只能是 auto、mxc、elevated");
    expect(textOf({ info: { ...DEFAULT_SETTINGS.info, searchSources: [{ kind: "nope" }] } })).toMatch(/^设置不合法：info\.searchSources\.0\./);
    expect(textOf({ maxConcurrentAgents: 0 })).toBe("设置不合法：maxConcurrentAgents 必须大于 0");
  });

  it("没有问题列表时退回原来的说法；认不出的问题用结构自己的说明", () => {
    expect(settingsProblemText([])).toBe("设置不合法");
    expect(settingsProblemText([{ code: "custom", path: ["x", "y"], message: "自定义的说明" }])).toBe("设置不合法：x.y 自定义的说明");
    expect(settingsProblemText([{ code: "custom", path: [], message: "整体不对" }])).toBe("设置不合法：整体不对");
  });

  it("合法的设置照旧保存", () => {
    const { s, out } = update({ info: { maxCostUsd: 0.01 }, runaway: { dailyCostUsd: 5 } });
    expect(out.ok).toBe(true);
    expect(s.state.settings().info.maxCostUsd).toBe(0.01);
    expect(s.state.settings().runaway.dailyCostUsd).toBe(5);
  });
});
