// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单计划的显示（design.md 6.4）：一步依赖哪几步，写成"第 N 步「标题」"。
import type { PlanStep, PlanStepStatus } from "@opendots/contracts";

export interface PlanDependency {
  id: string;
  /** 在计划里是第几步（从 1 数）；计划里找不到时为 null。 */
  index: number | null;
  /** 找不到时用编号代替。 */
  title: string;
  status: PlanStepStatus | null;
  /** 依赖算完成：做完了或者跳过了（和平台的依赖满足提醒一致）。 */
  satisfied: boolean;
}

export function planDependencies(step: PlanStep, plan: readonly PlanStep[]): PlanDependency[] {
  return step.dependsOn.map((id) => {
    const i = plan.findIndex((s) => s.id === id);
    const dep = i < 0 ? null : plan[i]!;
    return {
      id,
      index: i < 0 ? null : i + 1,
      title: dep?.title ?? id,
      status: dep?.status ?? null,
      satisfied: dep?.status === "done" || dep?.status === "skipped",
    };
  });
}

export function dependencyLabel(dep: PlanDependency): string {
  return dep.index === null ? dep.title : `第 ${dep.index} 步「${dep.title}」`;
}
