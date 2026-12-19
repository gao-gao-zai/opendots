// SPDX-License-Identifier: GPL-3.0-or-later
// 统一档位在各家的对应（m4-spec 3.2、3.4、3.5、3.7）：支持哪几档、降档、实际的约束强度、联不联网、派活要不要批准。
// 决策函数、后台接线、网页、Dot 的 capabilities 共用这一份，免得各写一套、对不上（第 15 节第 5、6 条）。
// 根据条目配置和可验证的内置沙箱状态计算，派活时把结果记在 Agent 上。
import { PRESET_LABEL, PRESET_RANK, type AgentPreset } from "./enums.ts";
import type { AgentRuntime, RuntimeStatus } from "./entities.ts";
import { DEEPSEEK_HARNESS_RUNTIME_ID } from "./ids.ts";

/** 算档位只用到条目的这几样。 */
export type LevelRuntime = Pick<AgentRuntime, "id" | "kind" | "launch"> & {
  status?: Pick<RuntimeStatus, "sandbox"> | null;
};

/** 从严到宽（m4-spec 3.1）。 */
export const LEVELS_STRICT_TO_WIDE: readonly AgentPreset[] = ["read_only", "ask", "workspace_write", "full_access"];

/** 内置的 DeepSeek Harness 条目（m4-spec 3.2 的 dsh 一列）。你加的 ACP 条目哪怕命令也是 dsh，也按其他 ACP 算（3.7）。 */
export function isDeepseekHarness(rt: Pick<AgentRuntime, "id" | "kind">): boolean {
  return rt.kind === "acp" && rt.id === DEEPSEEK_HARNESS_RUNTIME_ID;
}

/**
 * 条目支持的档位（m4-spec 3.2、3.7），从严到宽：
 * - Codex、dsh：不支持每步审批；
 * - Claude、Antigravity、内置轻量助手：四档都支持，Windows MXC 不提供完全访问；
 * - 其他 ACP：完全访问，加上条目上按档位填了设置的那几档。
 */
export function supportedLevels(rt: LevelRuntime): AgentPreset[] {
  if (rt.kind === "builtin" && rt.status?.sandbox?.mode === "windows_mxc") return LEVELS_STRICT_TO_WIDE.filter((l) => l !== "full_access");
  if (rt.kind === "claude" || rt.kind === "builtin" || rt.kind === "antigravity") return [...LEVELS_STRICT_TO_WIDE];
  if (rt.kind === "codex" || isDeepseekHarness(rt)) return LEVELS_STRICT_TO_WIDE.filter((l) => l !== "ask");
  const filled = rt.launch?.levels ?? {};
  return LEVELS_STRICT_TO_WIDE.filter((l) => l === "full_access" || filled[l] !== undefined);
}

/** D-363: only a ready local builtin with an explicitly probed host capability exposes the preview. */
export function builtinHostTaskProblem(rt: AgentRuntime, level: AgentPreset, network: boolean): string | null {
  if (rt.machineId !== null || rt.source === "machine") return "内置轻量助手的电脑任务只支持本机";
  if (rt.status.sandbox?.mode === "windows_mxc") {
    if (level === "full_access" || network) return "Windows MXC 的电脑任务不支持完全访问或联网";
  }
  const mode = rt.status.sandbox?.mode;
  if (!rt.enabled || rt.status.state !== "ready" || (mode !== "bwrap" && mode !== "windows_mxc") || !rt.status.sandbox?.available) {
    return "内置轻量助手的电脑任务需要已就绪的本机运行时和通过探测的系统沙箱";
  }
  const caps = rt.status.capabilities?.execution;
  const allowed = level === "full_access" ? caps?.hostFullAccess : level === "read_only" ? caps?.hostReadOnly : caps?.hostWorkspaceWrite;
  return allowed && rt.status.supportedLevels.includes(level) ? null : "内置轻量助手的电脑任务预览尚未开启，或所选档位未通过检测";
}

/**
 * 降档（m4-spec 3.4）：支持请求的档位就用它；不支持就用比它更严的、支持的最宽一档；没有更严的可用，返回 null（拒绝派活）。
 * 从不往宽里降。
 */
export function downgradeLevel(supported: readonly AgentPreset[], requested: AgentPreset): AgentPreset | null {
  if (supported.includes(requested)) return requested;
  let best: AgentPreset | null = null;
  for (const l of supported) {
    if (PRESET_RANK[l] < PRESET_RANK[requested] && (best === null || PRESET_RANK[l] > PRESET_RANK[best])) best = l;
  }
  return best;
}

/** 实际的约束强度（m4-spec 3.2 的第二张表）。 */
export interface Enforcement {
  /** 写的范围：os 系统沙箱；rules 靠智能体自己的权限规则（Claude）或者它自己实现的模式（其他 ACP），没有系统隔离；none 不限。 */
  writes: "os" | "rules" | "none";
  /** 断网：blocked 断得了；web_tools_only 只挡得住网页工具，命令照样能联网（Claude）；open 不限。 */
  network: "blocked" | "web_tools_only" | "open";
  /** 拒绝读取（m4-spec 9.4）：yes 能（Codex 的沙箱）；partial 只拦得住一部分（Claude 的 canUseTool）；no 不能。 */
  denyRead: "yes" | "partial" | "no";
}

/**
 * 这个条目在这一档、这个联网开关下实际的约束强度（m4-spec 3.2、3.7）。level 是实际用的档位（已经降过的）；
 * Codex、dsh 的每步审批不支持，按降成的只读算。联网开关只对断得了网的组合有用。
 */
export function enforcement(rt: LevelRuntime, level: AgentPreset, network: boolean): Enforcement {
  if (level === "full_access") return { writes: "none", network: "open", denyRead: "no" };
  if (rt.kind === "codex") return { writes: "os", network: network ? "open" : "blocked", denyRead: "yes" };
  if (rt.kind === "builtin") {
    if (rt.status?.sandbox?.available === true) {
      return { writes: "os", network: network ? "open" : "blocked", denyRead: "yes" };
    }
    return { writes: "rules", network: "open", denyRead: "partial" };
  }
  if (rt.kind === "claude") return { writes: "rules", network: network ? "open" : "web_tools_only", denyRead: "partial" };
  if (rt.kind === "antigravity") {
    // CLI 沙箱启动成功只说明开关可用，未核实实际写入边界。
    return {
      writes: "rules",
      network: network ? "open" : "web_tools_only",
      denyRead: "partial",
    };
  }
  if (isDeepseekHarness(rt)) return { writes: "os", network: "open", denyRead: "no" };
  return { writes: "rules", network: "open", denyRead: "no" };
}

/**
 * Agent 上的 effectiveNetwork（m4-spec 3.4，第 15 节第 5 条）：联网开关打开，或者这一档关不住网，就是 true。
 * Claude 的命令联网挡不住，只挡得住网页工具，也算联网。
 */
export function effectiveNetwork(rt: LevelRuntime, level: AgentPreset, network: boolean): boolean {
  return enforcement(rt, level, network).network !== "blocked";
}

/**
 * 派活要不要你批准（m4-spec 3.5，D-135 第 3 点的推广，第 15 节第 6 条）：派出的 Agent 不经批准就能联网，或者能读到你所有的文件，就要。
 * 只有 Codex 的只读、工作区可写，联网开关关着时不用。level 是实际用的档位。
 */
export function needsSpawnApproval(rt: LevelRuntime, level: AgentPreset, network: boolean): boolean {
  const e = enforcement(rt, level, network);
  return !(e.network === "blocked" && e.denyRead === "yes");
}

// ---------- 给人和 Dot 看的文字 ----------

/** 种类的叫法。 */
export function runtimeKindLabel(rt: Pick<AgentRuntime, "id" | "kind">): string {
  if (rt.kind === "codex") return "Codex";
  if (rt.kind === "claude") return "Claude Code";
  if (rt.kind === "builtin") return "轻量助手";
  if (rt.kind === "antigravity") return "Antigravity";
  return isDeepseekHarness(rt) ? "DeepSeek Harness" : "ACP 智能体";
}

/** 约束强度写成一句话（m4-spec 3.2 的第二张表），批准卡片和 capabilities 用。 */
export function enforcementText(rt: Pick<AgentRuntime, "id" | "kind">, e: Enforcement): string {
  const writes =
    e.writes === "os"
      ? "写的范围有系统沙箱"
      : e.writes === "none"
        ? "写不受限"
        : rt.kind === "claude"
          ? "写的范围靠 Claude 自己的权限规则，没有系统隔离"
          : rt.kind === "builtin"
            ? "没有系统沙箱：文件工具按路径限制（尽力而为），命令需逐条批准"
            : rt.kind === "antigravity"
              ? "写的范围靠 OpenDots 权限拦截与用户审批，系统隔离未经验证"
              : "写的范围由智能体自己实现，OpenDots 没验证";
  const net = e.network === "blocked" ? "断网" : e.network === "web_tools_only" ? "断网只挡得住网页工具，命令能联网" : "能联网";
  const read = e.denyRead === "yes" ? "能拒绝读取" : e.denyRead === "partial" ? "拒绝读取只拦得住一部分" : "挡不住读文件";
  return `${writes}，${net}，${read}`;
}

/**
 * 为什么要你批准（m4-spec 3.5），比如"DeepSeek Harness 关不住网，也挡不住读文件"。不用批准的组合返回 null。
 * name 是条目的显示名。
 */
export function spawnApprovalReason(rt: LevelRuntime, name: string, level: AgentPreset, network: boolean): string | null {
  if (!needsSpawnApproval(rt, level, network)) return null;
  const e = enforcement(rt, level, network);
  const parts: string[] = [];
  if (level === "full_access") parts.push("完全访问能读写你所有的文件");
  else {
    if (network) parts.push("联网开关打开");
    else if (e.network === "open") parts.push("关不住网");
    else if (e.network === "web_tools_only") parts.push("命令联网挡不住");
    if (e.denyRead === "no") parts.push("挡不住读文件");
    else if (e.denyRead === "partial") parts.push("拒绝读取只拦得住一部分");
  }
  return `${name} ${parts.join("，也")}`;
}

/**
 * 支持的档位写成一行（m4-spec 8.2）："只读、每步审批（降为只读）、工作区可写、完全访问"。
 * 不支持、也没有更严的可降的，写"（不支持）"。
 */
export function levelsText(rt: LevelRuntime): string {
  const supported = supportedLevels(rt);
  return LEVELS_STRICT_TO_WIDE.map((l) => {
    if (supported.includes(l)) return PRESET_LABEL[l];
    const to = downgradeLevel(supported, l);
    return to ? `${PRESET_LABEL[l]}（降为${PRESET_LABEL[to]}）` : `${PRESET_LABEL[l]}（不支持）`;
  }).join("、");
}
