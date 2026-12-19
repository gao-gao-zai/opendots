// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目的读法（m4-spec 2.2、2.3、6.1）：内置条目的样子、按编号或名字取条目、派活时抄到 Agent 上的能力和状态目录名。
// 处理函数（runtime.ts 的命令、agent.ts 的派活、helpers.ts 的账号）共用，不 import 任何处理函数，免得循环引用。
import {
  ANTIGRAVITY_RUNTIME_ID,
  BUILTIN_RUNTIME_ID,
  BUILTIN_RUNTIME_IDS,
  CLAUDE_RUNTIME_ID,
  CODEX_RUNTIME_ID,
  DEEPSEEK_HARNESS_RUNTIME_ID,
  accountIdFor,
  antigravityCapabilities,
  builtinCapabilities,
  codexCapabilities,
  remoteRuntimeId,
  remoteRuntimeName,
  type RemoteRuntimeKind,
  supportedLevels,
  type AgentCapabilities,
  type AgentRuntime,
  type RuntimeStatus,
} from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { sha256Hex } from "../sha256.ts";
import type { StateView } from "../state.ts";

/** 还没检测过的状态。supportedLevels 按 contracts 的 levels.ts 算（m4-spec 3.4），和派活时用的是同一份。 */
export function unknownStatus(rt: Pick<AgentRuntime, "id" | "kind" | "launch">): RuntimeStatus {
  return {
    state: "unknown",
    version: null,
    versionMessage: null,
    models: [],
    efforts: [],
    supportedLevels: supportedLevels(rt),
    capabilities: null,
    message: null,
    probedAt: null,
  };
}

/**
 * 内置条目（m4-spec 2.3，D-356）。不是内置编号的返回 null。
 * Codex 的配置仍在 settings.codex，条目只记启用开关、名字和检测结果（2.2）。
 */
export function builtinRuntime(id: string, now: string): AgentRuntime | null {
  const base = {
    source: "builtin" as const,
    accountId: accountIdFor(id),
    defaultModel: null,
    launch: null,
    modelApi: null,
    claude: null,
    builtin: null,
    antigravity: null,
    machineId: null,
    remote: null,
    createdAt: now,
    updatedAt: now,
  };
  let rt: Omit<AgentRuntime, "status">;
  switch (id) {
    case CODEX_RUNTIME_ID:
      rt = { ...base, id, kind: "codex", name: "codex", enabled: true };
      break;
    case CLAUDE_RUNTIME_ID:
      rt = {
        ...base,
        id,
        kind: "claude",
        name: "claude",
        enabled: false,
        claude: { auth: "api_key", configDir: null, executable: null },
        modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: null, useProxy: true },
      };
      break;
    case DEEPSEEK_HARNESS_RUNTIME_ID:
      rt = {
        ...base,
        id,
        kind: "acp",
        name: "deepseek-harness",
        enabled: false,
        launch: { command: "dsh", args: ["--profile", "acp"], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels: {} },
        modelApi: { upstreamUrl: "https://api.deepseek.com/anthropic", secretName: null, useProxy: true, extraPaths: ["/v1/files"] },
      };
      break;
    case BUILTIN_RUNTIME_ID:
      rt = {
        ...base,
        id,
        kind: "builtin",
        name: "轻量助手",
        enabled: false,
        builtin: { model: null, maxModelRequests: 60, maxDurationMin: 30 },
      };
      break;
    case ANTIGRAVITY_RUNTIME_ID:
      rt = {
        ...base,
        id,
        kind: "antigravity",
        name: "antigravity",
        enabled: false,
        antigravity: { auth: "oauth", executable: null, configDir: null, sandbox: true },
      };
      break;
    default:
      return null;
  }
  return { ...rt, status: unknownStatus(rt) };
}

/**
 * 服务器上的条目（m7-spec 8.1）：机器连上并探测过后自动建，`rt:codex@<机器编号>`、`rt:claude@<机器编号>`，source 是 machine。
 * 启动命令、模型接口、Claude 设置一律为 null；程序路径、配置目录在 remote 里，空的用探测到的、服务器默认的。
 * Claude 的"读服务器上的用户设置"默认开（8.2），Codex 的为 null。
 */
export function remoteRuntimeRecord(kind: RemoteRuntimeKind, machine: { id: string; name: string }, now: string): AgentRuntime {
  const id = remoteRuntimeId(kind, machine.id);
  const rt: Omit<AgentRuntime, "status"> = {
    id,
    kind,
    name: remoteRuntimeName(kind, machine.name),
    source: "machine",
    enabled: true,
    accountId: accountIdFor(id),
    defaultModel: null,
    launch: null,
    modelApi: null,
    claude: null,
    builtin: null,
    antigravity: null,
    machineId: machine.id,
    // "读服务器上的用户设置"默认关（m7-spec 8.2）：开了以后 settings.json 里的 permissions.allow、PreToolUse hook 先于 OpenDots 的
    // 档位和拒绝读取放行，X10 核实盖得住之前不默认开（A2 复核第 3 条）
    remote: { executable: null, configDir: null, readUserSettings: kind === "claude" ? false : null },
    createdAt: now,
    updatedAt: now,
  };
  return { ...rt, status: unknownStatus(rt) };
}

/**
 * 按编号取条目。内置条目还没补齐（runtime.ensure_builtin 之前，比如核心的单元测试）时，按内置的样子算，不落库：
 * Codex 派活从不看检测结果，升级后第一次启动也不能挡（m4-spec 8.1）。
 */
export function runtimeOf(d: Draft, id: string): AgentRuntime | null {
  return d.get("agentRuntimes", id) ?? builtinRuntime(id, d.now);
}

/** 按名字取条目（agent_spawn 的 agent 参数，m4-spec 8.1）。还没补齐的内置条目也认。 */
export function runtimeByName(d: Draft, name: string): AgentRuntime | null {
  const hit = d.find("agentRuntimes", { name }, { limit: 1 })[0];
  if (hit) return hit;
  for (const id of BUILTIN_RUNTIME_IDS) {
    if (d.get("agentRuntimes", id)) continue;
    const b = builtinRuntime(id, d.now)!;
    if (b.name === name) return b;
  }
  return null;
}

/** 所有条目：已有的加上还没补齐的内置条目（capabilities 一类的列表用）。内置的在前，其余按建的先后。 */
export function allRuntimes(view: Pick<StateView, "find">, now: string): AgentRuntime[] {
  const have = view.find("agentRuntimes", {}, { orderBy: "createdAt" });
  const builtins = BUILTIN_RUNTIME_IDS.map((id) => have.find((r) => r.id === id) ?? builtinRuntime(id, now)!);
  return [...builtins, ...have.filter((r) => !BUILTIN_RUNTIME_IDS.includes(r.id))];
}

/**
 * 条目还没检测出能力时（状态 unknown）派活抄到 Agent 上的能力（m4-spec 6.1）：Codex 用常量；
 * Claude 照 5.9；ACP 往保守里取（6.1：插话一律 none；恢复、MCP 没检测出来就当不支持，走接续说明和按格式汇报）。
 */
export function fallbackCapabilities(kind: AgentRuntime["kind"]): AgentCapabilities {
  const c = codexCapabilities();
  if (kind === "codex") return c;
  if (kind === "builtin") return builtinCapabilities();
  if (kind === "antigravity") return antigravityCapabilities();
  if (kind === "claude") {
    return {
      ...c,
      execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false },
      turns: { steering: "after_tools", steeringMergesMessages: true, interruptStopsCommands: true, steerDuringCompaction: true },
      context: { canCompact: true, compactAcceptsInstructions: true },
    };
  }
  return {
    ...c,
    execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false },
    turns: { steering: "none", steeringMergesMessages: false, interruptStopsCommands: false, steerDuringCompaction: false },
    sessions: { resumable: false, resumeKeepsConfig: false, pendingRequestsSurviveRestart: false },
    context: { canCompact: false, compactAcceptsInstructions: false },
    reports: { supportsMcp: false },
    usage: { reportsContextUsage: "estimated" },
  };
}

/**
 * Agent 的状态目录名（m4-spec 4.2、5.3）：Agent 编号 sha256 的前 12 个十六进制字符，照 D-170。
 * 后台把它放在 `<数据目录>/agents/<名字>/` 下。
 */
export function stateDirName(agentId: string): string {
  return sha256Hex(agentId).slice(0, 12);
}

/**
 * 这个 Agent 要不要自己的状态目录（m4-spec 4.2、5.3）：ACP、Antigravity、内置轻量助手都要；Claude 用 API 密钥时要
 * （按 Agent 分开的配置目录），订阅登录时用条目的配置目录，不要。Codex 不要。
 */
export function needsStateDir(rt: Pick<AgentRuntime, "kind" | "claude">): boolean {
  if (rt.kind === "acp" || rt.kind === "builtin" || rt.kind === "antigravity") return true;
  if (rt.kind === "claude") return rt.claude?.auth !== "subscription";
  return false;
}

/** 不能派活的状态（m4-spec 8.1）：unknown 不挡。 */
export function unusableReason(rt: AgentRuntime): string | null {
  if (!rt.enabled) return `外部智能体「${rt.name}」已停用`;
  if (rt.kind === "antigravity") {
    if (rt.machineId !== null || rt.source === "machine") return "Antigravity 只支持本机项目任务";
    if (!rt.antigravity) return `「${rt.name}」未配置 Antigravity 认证`;
    if (rt.antigravity.auth === "api_key" && (!rt.modelApi?.useProxy || !rt.modelApi.secretName)) {
      return `「${rt.name}」的 Antigravity API 密钥模式必须配置密钥，并通过 OpenDots 本机代理`;
    }
    if (rt.antigravity.auth === "oauth" && rt.modelApi !== null) return `「${rt.name}」的 Antigravity OAuth 模式必须使用 CLI 原生登录`;
  }
  const why = rt.status.message ? `：${rt.status.message}` : "";
  switch (rt.status.state) {
    case "not_installed":
      return `外部智能体「${rt.name}」没有安装${why}`;
    case "needs_auth":
      return `外部智能体「${rt.name}」需要登录或配置密钥${why}`;
    case "error":
      return `外部智能体「${rt.name}」现在不可用${why}`;
    default:
      return null;
  }
}

/** 条目名字的写法（m4-spec 2.2）：字母、数字、-、中文。 */
export const RUNTIME_NAME_RE = /^[A-Za-z0-9\-\p{Script=Han}]+$/u;
export const RUNTIME_NAME_MAX = 40;
