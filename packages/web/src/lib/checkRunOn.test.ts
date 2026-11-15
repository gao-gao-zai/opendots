// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_RUN_ON, runOnOf, runOnText } from "./checkRunOn.ts";

describe("检查命令的运行时机（6.4）", () => {
  it("初始化命令没有；早期没有记录的检查命令按默认值；记录了的照用", () => {
    expect(runOnOf({ kind: "init", runOn: null })).toBeNull();
    expect(runOnOf({ kind: "check" })).toEqual(DEFAULT_RUN_ON);
    expect(runOnOf({ kind: "check", runOn: { afterReport: false, beforeMerge: true, readOnlyAgents: false } })).toEqual({
      afterReport: false,
      readOnlyAgents: false,
      beforeMerge: true,
    });
    expect(runOnOf({ kind: "check", runOn: { readOnlyAgents: "yes" } })).toEqual(DEFAULT_RUN_ON);
  });

  it("一句话说明", () => {
    expect(runOnText(DEFAULT_RUN_ON)).toBe("每次交回汇报后（只读 Agent 不跑）、合并前");
    expect(runOnText({ afterReport: true, readOnlyAgents: true, beforeMerge: false })).toBe("每次交回汇报后（只读 Agent 也跑）");
    expect(runOnText({ afterReport: false, readOnlyAgents: false, beforeMerge: true })).toBe("合并前");
    expect(runOnText({ afterReport: false, readOnlyAgents: false, beforeMerge: false })).toBe("不自动跑");
  });
});
