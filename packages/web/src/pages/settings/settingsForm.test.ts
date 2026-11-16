// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, Settings } from "@opendots/contracts";
import {
  INFO_LIMIT_GROUPS,
  PATROL_GROUPS,
  SETTING_GROUPS,
  MEMORY_GROUPS,
  fieldProblem,
  getPath,
  setPath,
  settingsPatch,
  settingsProblems,
  type SettingField,
} from "./settingsForm.ts";

describe("settingsForm", () => {
  it("字段路径都对得上默认设置", () => {
    for (const g of SETTING_GROUPS) for (const f of g.fields) expect(getPath(DEFAULT_SETTINGS, f.path), f.path).not.toBeUndefined();
    expect(settingsProblems(DEFAULT_SETTINGS)).toEqual([]);
  });

  it("记忆和压缩（m3-spec 8.6）：字段路径都对得上默认设置；usage 挪到这一页，标签改成压缩触发点和硬上限", () => {
    for (const g of MEMORY_GROUPS) for (const f of g.fields) expect(getPath(DEFAULT_SETTINGS, f.path), f.path).not.toBeUndefined();
    expect(settingsProblems(DEFAULT_SETTINGS, MEMORY_GROUPS)).toEqual([]);
    const labels = MEMORY_GROUPS.flatMap((g) => g.fields).filter((f) => f.path.startsWith("usage.")).map((f) => f.label);
    expect(labels.join("、")).toContain("压缩触发点");
    expect(labels.join("、")).toContain("硬上限");
    expect(SETTING_GROUPS.flatMap((g) => g.fields).some((f) => f.path.startsWith("usage."))).toBe(false);
    // 上限按设置结构：每条记忆、档案最多 20000 字
    const entry = MEMORY_GROUPS.flatMap((g) => g.fields).find((f) => f.path === "memory.entryMaxChars")!;
    expect(fieldProblem(entry, 20_001)).toBe(`${entry.label}：不能大于 20000`);
    expect(Settings.safeParse(setPath(DEFAULT_SETTINGS, "memory.entryMaxChars", 20_000)).success).toBe(true);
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

  // 审查 journey-1：表单放行的值服务端也要收，不然只回"设置不合法"，表单里看不出问题。
  const numericFields = (): SettingField[] =>
    [...SETTING_GROUPS, ...PATROL_GROUPS, ...INFO_LIMIT_GROUPS, ...MEMORY_GROUPS].flatMap((g) => g.fields).filter((f) => f.min !== undefined);

  it("每个数字字段：表单允许的最小值，设置结构也收", () => {
    for (const f of numericFields()) {
      const s = setPath(DEFAULT_SETTINGS, f.path, f.min);
      expect(fieldProblem(f, f.min), f.path).toBeNull();
      expect(Settings.safeParse(s).success, `${f.path} = ${f.min}`).toBe(true);
    }
  });

  it("花费上限填 0：表单在保存前就提示（结构要求大于 0）；留空表示不设", () => {
    for (const path of ["runaway.dailyCostUsd", "info.maxCostUsd"]) {
      const groups = path.startsWith("info.") ? INFO_LIMIT_GROUPS : SETTING_GROUPS;
      const f = groups.flatMap((g) => g.fields).find((x) => x.path === path)!;
      const zero = setPath(DEFAULT_SETTINGS, path, 0);
      expect(Settings.safeParse(zero).success, path).toBe(false);
      expect(fieldProblem(f, 0), path).toBe(`${f.label}：不能小于 0.01`);
      expect(settingsProblems(zero, groups), path).toEqual([`${f.label}：不能小于 0.01`]);
      expect(settingsProblems(setPath(DEFAULT_SETTINGS, path, null), groups), path).toEqual([]);
      expect(settingsProblems(setPath(DEFAULT_SETTINGS, path, 0.01), groups), path).toEqual([]);
    }
  });
});
