// SPDX-License-Identifier: GPL-3.0-or-later
// 巡检、停滞检测和按计划算的规则检查（m2-spec 5.2–5.4）。C 块的文件：第 0 步只放钩子。
import type { WorkOrder } from "@opendots/contracts";
import type { Draft } from "./draft.ts";

/**
 * 同一步派了太多 Agent（m2-spec 5.4）：计划的某一步负责的 Agent 到了 settings.rules.stepAgentsWarn 个时，
 * 返回一句提醒，写进这次 agent_spawn 或 plan_update 的工具结果；不用提醒时返回 null。
 * 调用点：handlers/agent.ts 的 agent.spawn（不指定步骤，stepId 为 null）、handlers/workorder.ts 的 plan.update（逐步）。
 * 第 0 步的空实现：一律返回 null（C 块填）。
 */
export function stepAgentWarning(_d: Draft, _wo: WorkOrder, _stepId: string | null): string | null {
  return null;
}
