// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

/** 电脑任务显式选择 host；缺少工作区不能被解释为电脑任务。 */
export const AgentTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workspace"), workspaceId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("host") }),
]);
export type AgentTarget = z.infer<typeof AgentTarget>;

export const HostEnvironment = z.object({
  generation: z.number().int().positive(),
  state: z.enum(["preparing", "ready", "cleaning", "cleaned", "missing"]),
  error: z.string().nullable().default(null),
});
export type HostEnvironment = z.infer<typeof HostEnvironment>;

/** 供命令和工具入口共同使用；兼容输入只保留一种来源。 */
export function validateAgentTarget(input: { target?: AgentTarget; workspaceId?: string }, ctx: z.RefinementCtx): void {
  if (input.target !== undefined && input.workspaceId !== undefined) {
    ctx.addIssue({ code: "custom", path: ["target"], message: "target 和 workspaceId 只能给一个" });
  } else if (input.target === undefined && !input.workspaceId?.trim()) {
    ctx.addIssue({ code: "custom", path: ["target"], message: "请选择项目工作区或电脑任务" });
  }
}
