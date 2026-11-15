// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { SETTING_GROUPS, fieldProblem, getPath, setPath, settingsPatch, settingsProblems } from "./settingsForm.ts";

describe("settingsForm", () => {
  it("字段路径都对得上默认设置", () => {
    for (const g of SETTING_GROUPS) for (const f of g.fields) expect(getPath(DEFAULT_SETTINGS, f.path), f.path).not.toBeUndefined();
    expect(settingsProblems(DEFAULT_SETTINGS)).toEqual([]);
  });

  it("setPath 不改原对象", () => {
    const next = setPath(DEFAULT_SETTINGS, "runaway.toolCallsPerBatch", 50);
    expect(next.runaway.toolCallsPerBatch).toBe(50);
    expect(next.runaway.modelRequestsPerBatch).toBe(DEFAULT_SETTINGS.runaway.modelRequestsPerBatch);
    expect(DEFAULT_SETTINGS.runaway.toolCallsPerBatch).toBe(30);
    expect(next.watchdog).toBe(DEFAULT_SETTINGS.watchdog);
  });

  it("只带改过的整段", () => {
    let s = setPath(DEFAULT_SETTINGS, "runaway.dailyCostUsd", 5);
    s = setPath(s, "maxConcurrentAgents", 2);
    expect(settingsPatch(DEFAULT_SETTINGS, s)).toEqual({
      maxConcurrentAgents: 2,
      runaway: { ...DEFAULT_SETTINGS.runaway, dailyCostUsd: 5 },
    });
    expect(settingsPatch(DEFAULT_SETTINGS, DEFAULT_SETTINGS)).toEqual({});
  });

  it("校验数字", () => {
    const f = { path: "x", label: "上限", kind: "int" as const, min: 1 };
    expect(fieldProblem(f, 0)).toBe("上限：不能小于 1");
    expect(fieldProblem(f, 1.5)).toBe("上限：请填整数");
    expect(fieldProblem(f, null)).toBe("上限：请填一个数");
    expect(fieldProblem({ ...f, kind: "nullableNumber" }, null)).toBeNull();
  });
});
