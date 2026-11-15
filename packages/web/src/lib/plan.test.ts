// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { PlanStep } from "@opendots/contracts";
import { dependencyLabel, planDependencies } from "./plan.ts";

const step = (id: string, title: string, extra: Partial<PlanStep> = {}): PlanStep => ({
  id,
  title,
  status: "pending",
  dependsOn: [],
  agentIds: [],
  notes: null,
  ...extra,
});

describe("planDependencies", () => {
  const plan = [
    step("a", "设计接口", { status: "done" }),
    step("b", "写迁移", { status: "skipped" }),
    step("c", "写后端", { status: "in_progress" }),
    step("d", "写页面", { dependsOn: ["a", "c", "zz", "b"] }),
  ];

  it("按依赖列表的顺序给出第几步、标题、是否完成；找不到的用编号代替", () => {
    const deps = planDependencies(plan[3]!, plan);
    expect(deps).toEqual([
      { id: "a", index: 1, title: "设计接口", status: "done", satisfied: true },
      { id: "c", index: 3, title: "写后端", status: "in_progress", satisfied: false },
      { id: "zz", index: null, title: "zz", status: null, satisfied: false },
      { id: "b", index: 2, title: "写迁移", status: "skipped", satisfied: true },
    ]);
    expect(deps.map(dependencyLabel)).toEqual(["第 1 步「设计接口」", "第 3 步「写后端」", "zz", "第 2 步「写迁移」"]);
  });

  it("没有依赖时为空", () => {
    expect(planDependencies(plan[0]!, plan)).toEqual([]);
  });
});
