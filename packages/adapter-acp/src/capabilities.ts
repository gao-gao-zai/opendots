// SPDX-License-Identifier: GPL-3.0-or-later
// ACP 条目的能力（m4-spec 6.1）：由 initialize 的响应推出；插话一律 none。
import type { AgentCapabilities, AgentPreset, AgentRuntime } from "@opendots/contracts";
import { PRESET_RANK } from "@opendots/contracts";
import type * as acp from "@agentclientprotocol/sdk";
import { DSH_SUPPORTED_LEVELS, isDshRuntime } from "./dsh.ts";

/** ACP v1：客户端和智能体都只说协议版本 1（m4-spec 4.1）。 */
export const ACP_SUPPORTED_PROTOCOL_VERSION = 1;

/** 还没检测过（不知道 initialize 回了什么）时的能力：按最保守的算。 */
export function unknownAcpCapabilities(): AgentCapabilities {
  return {
    execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false },
    turns: { steering: "none", steeringMergesMessages: false, interruptStopsCommands: false, steerDuringCompaction: false },
    sessions: { resumable: false, resumeKeepsConfig: false, pendingRequestsSurviveRestart: false },
    context: { canCompact: false, compactAcceptsInstructions: false },
    workspace: { agentCanCommit: true },
    reports: { supportsMcp: false },
    usage: { reportsContextUsage: "estimated" },
  };
}

/** dsh 0.2.2-rc.1 的能力（acp 验证 4.1：resume、close、HTTP MCP，没有 loadSession）。检测前先用它。 */
export function dshCapabilities(): AgentCapabilities {
  const c = unknownAcpCapabilities();
  c.sessions = { resumable: true, resumeKeepsConfig: true, pendingRequestsSurviveRestart: false };
  c.reports = { supportsMcp: true };
  return c;
}

/** 由 initialize 的响应推出能力（m4-spec 6.1）。 */
export function capabilitiesFromInitialize(init: acp.InitializeResponse, runtime: Pick<AgentRuntime, "id">): AgentCapabilities {
  const ac = init.agentCapabilities ?? {};
  const sc = ac.sessionCapabilities ?? {};
  const c = unknownAcpCapabilities();
  c.sessions = {
    resumable: Boolean(sc.resume) || ac.loadSession === true,
    // dsh 的模型和思考强度存在会话文件里；别的不知道，按"恢复后要重传"算。适配器恢复时总是重传（m4-spec 6.2）。
    resumeKeepsConfig: isDshRuntime(runtime),
    pendingRequestsSurviveRestart: false,
  };
  c.reports = { supportsMcp: ac.mcpCapabilities?.http === true };
  return c;
}

/**
 * 条目支持的档位（m4-spec 3.4、3.7）：dsh 按 3.2 节；其他 ACP 只有完全访问，加上在条目上按档位填了设置的。
 * 结果按从严到宽排。
 */
export function acpSupportedLevels(runtime: Pick<AgentRuntime, "id" | "launch">): AgentPreset[] {
  if (isDshRuntime(runtime)) return [...DSH_SUPPORTED_LEVELS];
  const set = new Set<AgentPreset>(["full_access"]);
  for (const k of Object.keys(runtime.launch?.levels ?? {}) as AgentPreset[]) {
    if (runtime.launch?.levels[k]) set.add(k);
  }
  return [...set].sort((a, b) => PRESET_RANK[a] - PRESET_RANK[b]);
}
