// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

/** 电脑任务显式选择 host；缺少工作区不能被解释为电脑任务。工具集 V6、V7 的 agent_spawn 用它，冻结不改。 */
export const AgentTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workspace"), workspaceId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("host") }),
]);
export type AgentTarget = z.infer<typeof AgentTarget>;

/**
 * 工具集 V8 的派活目标（m7-spec 11.1，D-353）：host 目标可以带 machineId，在那台服务器上派电脑任务；
 * 不给 machineId 就是本机，和 V7 一样。Dot 只能用自己 hostMachineIds 里的机器（core 核对）。
 */
export const AgentTargetV8 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workspace"), workspaceId: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("host"),
    machineId: z.string().min(1).optional().describe("在哪台服务器上跑（机器编号）；不给就是本机"),
  }),
]);
export type AgentTargetV8 = z.infer<typeof AgentTargetV8>;

export const HostEnvironment = z.object({
  generation: z.number().int().positive(),
  state: z.enum(["preparing", "ready", "cleaning", "cleaned", "missing"]),
  error: z.string().nullable().default(null),
});
export type HostEnvironment = z.infer<typeof HostEnvironment>;

/** 供命令和工具入口共同使用；兼容输入只保留一种来源。 */
export function validateAgentTarget(input: { target?: AgentTarget | AgentTargetV8; workspaceId?: string }, ctx: z.RefinementCtx): void {
  if (input.target !== undefined && input.workspaceId !== undefined) {
    ctx.addIssue({ code: "custom", path: ["target"], message: "target 和 workspaceId 只能给一个" });
  } else if (input.target === undefined && !input.workspaceId?.trim()) {
    ctx.addIssue({ code: "custom", path: ["target"], message: "请选择项目工作区或电脑任务" });
  }
}
