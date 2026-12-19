// SPDX-License-Identifier: GPL-3.0-or-later
// 适配器的能力声明（m1-spec 4.2、m4-spec 6.1）。
// 条目的检测结果里带一份；派活时抄一份到 Agent 上，决策函数只读 Agent 上的这份（重放时结果不变）。
// 老事件里的 Agent 没有这份，投影时补 Codex 的常量（m4-spec 6.1、13.2）。
import { z } from "zod";

export const AgentCapabilities = z.object({
  execution: z.object({
    hostReadOnly: z.boolean().default(false),
    hostWorkspaceWrite: z.boolean().default(false),
    hostFullAccess: z.boolean().default(false),
  }).prefault({}),
  turns: z.object({
    /** none：不能中途插话，消息排到这一轮结束（m4-spec 6.2）。 */
    steering: z.enum(["immediate", "after_tools", "none"]),
    steeringMergesMessages: z.boolean(),
    interruptStopsCommands: z.boolean(),
    steerDuringCompaction: z.boolean(),
  }),
  sessions: z.object({ resumable: z.boolean(), resumeKeepsConfig: z.boolean(), pendingRequestsSurviveRestart: z.boolean() }),
  context: z.object({ canCompact: z.boolean(), compactAcceptsInstructions: z.boolean() }),
  workspace: z.object({ agentCanCommit: z.boolean() }),
  reports: z.object({ supportsMcp: z.boolean() }),
  /** estimated：ACP 的 usage_update（m4-spec 4.5）。 */
  usage: z.object({ reportsContextUsage: z.enum(["exact", "estimated", "estimated_after_compaction", "none"]) }),
});
export type AgentCapabilities = z.infer<typeof AgentCapabilities>;

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

/** Codex 0.169.0 的能力（m1-spec 4.2）。adapter-codex 用它；老数据的 Agent 投影时也补它（m4-spec 6.1）。 */
export const CODEX_CAPABILITIES: AgentCapabilities = deepFreeze({
  execution: { hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: true },
  turns: {
    steering: "immediate",
    steeringMergesMessages: false,
    interruptStopsCommands: false,
    steerDuringCompaction: false,
  },
  sessions: { resumable: true, resumeKeepsConfig: false, pendingRequestsSurviveRestart: false },
  context: { canCompact: true, compactAcceptsInstructions: false },
  workspace: { agentCanCommit: false },
  reports: { supportsMcp: true },
  usage: { reportsContextUsage: "estimated_after_compaction" },
});

/** CODEX_CAPABILITIES 的一份可以改的副本（默认值、新建实体用，免得共用同一个冻结的对象）。 */
export function codexCapabilities(): AgentCapabilities {
  return JSON.parse(JSON.stringify(CODEX_CAPABILITIES)) as AgentCapabilities;
}

/**
 * 内置轻量助手（D-356～D-363，builtin-agent-spec 6.1）的能力声明。
 * 电脑任务能力默认关闭，由本机预览开关和运行时实测结果单独启用（D-363）。
 */
export const BUILTIN_CAPABILITIES: AgentCapabilities = deepFreeze({
  execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false },
  turns: {
    steering: "after_tools",
    steeringMergesMessages: false,
    interruptStopsCommands: true,
    steerDuringCompaction: false,
  },
  sessions: { resumable: true, resumeKeepsConfig: true, pendingRequestsSurviveRestart: false },
  context: { canCompact: false, compactAcceptsInstructions: false },
  workspace: { agentCanCommit: false },
  reports: { supportsMcp: false },
  usage: { reportsContextUsage: "exact" },
});

/** BUILTIN_CAPABILITIES 的可变副本。 */
export function builtinCapabilities(): AgentCapabilities {
  return JSON.parse(JSON.stringify(BUILTIN_CAPABILITIES)) as AgentCapabilities;
}

/** Antigravity (`agy acp`) 的能力声明。 */
export const ANTIGRAVITY_CAPABILITIES: AgentCapabilities = deepFreeze({
  execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false },
  turns: {
    steering: "none",
    steeringMergesMessages: false,
    interruptStopsCommands: true,
    steerDuringCompaction: false,
  },
  sessions: { resumable: true, resumeKeepsConfig: false, pendingRequestsSurviveRestart: false },
  context: { canCompact: false, compactAcceptsInstructions: false },
  workspace: { agentCanCommit: false },
  reports: { supportsMcp: true },
  usage: { reportsContextUsage: "exact" },
});

export function antigravityCapabilities(): AgentCapabilities {
  return JSON.parse(JSON.stringify(ANTIGRAVITY_CAPABILITIES)) as AgentCapabilities;
}
