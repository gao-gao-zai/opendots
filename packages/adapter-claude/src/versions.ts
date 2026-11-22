// SPDX-License-Identifier: GPL-3.0-or-later
// 能力（m4-spec 5.9）、版本（5.10）和日志接口。
import type { AgentCapabilities, AgentPreset } from "@opendots/contracts";
import type { InitializeResult } from "@opendots/claude-runner/protocol";
import { RUNNER_PROTOCOL_VERSION } from "@opendots/claude-runner/protocol";

/** 和 runner 说的协议版本（m4-spec 5.10：不一致时条目标为不可用）。 */
export const CLAUDE_RUNNER_PROTOCOL_VERSION = RUNNER_PROTOCOL_VERSION;

/** 测过的版本（m4-spec 5.10）。 */
export const CLAUDE_TESTED_SDK_VERSION = "0.3.326";
export const CLAUDE_TESTED_CLI_VERSION = "2.1.326";
/** `mcpServersDelivery: "initialize"` 要这个版本（m4-spec 5.10）。 */
export const CLAUDE_MIN_CLI_VERSION = "2.1.261";

/** 安装时装的包（m4-spec 5.2）：SDK 和它的三个对等依赖，版本锁定为测过的（spike 里装的就是这几个）。 */
export const CLAUDE_SDK_PACKAGES: readonly string[] = Object.freeze([
  `@anthropic-ai/claude-agent-sdk@${CLAUDE_TESTED_SDK_VERSION}`,
  "@anthropic-ai/sdk@1.9.0",
  "@modelcontextprotocol/sdk@1.32.2",
  "zod@4.6.7",
]);

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

/** Claude 的能力（m4-spec 5.9，claude 验证 7.3）。 */
export const CLAUDE_CAPABILITIES: AgentCapabilities = deepFreeze({
  execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false },
  turns: {
    steering: "after_tools",
    steeringMergesMessages: true,
    interruptStopsCommands: true,
    steerDuringCompaction: true,
  },
  sessions: { resumable: true, resumeKeepsConfig: false, pendingRequestsSurviveRestart: false },
  context: { canCompact: true, compactAcceptsInstructions: true },
  workspace: { agentCanCommit: false },
  reports: { supportsMcp: true },
  usage: { reportsContextUsage: "estimated_after_compaction" },
});

/** 一份可以改的副本。 */
export function claudeCapabilities(): AgentCapabilities {
  return JSON.parse(JSON.stringify(CLAUDE_CAPABILITIES)) as AgentCapabilities;
}

/** Claude 四档都支持（m4-spec 3.2）。 */
export const CLAUDE_SUPPORTED_LEVELS: readonly AgentPreset[] = Object.freeze(["read_only", "ask", "workspace_write", "full_access"]);

/** 比较两个版本号的数字部分：负数表示 a 较低。 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function against(what: string, version: string | null, tested: string): string | null {
  if (version === null) return null;
  const c = compareVersions(version, tested);
  if (c < 0) return `${what} ${version} 低于测试过的 ${tested}，建议升级`;
  if (c > 0) return `${what} ${version} 高于测试过的 ${tested}，建议先跑一遍回放测试（D-142）`;
  return null;
}

/** 只关于版本的提示（m4-spec 7.2）：SDK 和 `claude` 各比一次。都和测过的一样时为 null。 */
export function claudeVersionMessage(init: Pick<InitializeResult, "sdkVersion" | "cliVersion">): string | null {
  const parts = [against("Claude Agent SDK", init.sdkVersion, CLAUDE_TESTED_SDK_VERSION), against("claude", init.cliVersion, CLAUDE_TESTED_CLI_VERSION)];
  const s = parts.filter((p): p is string => p !== null);
  return s.length ? s.join("；") : null;
}

/** 条目上显示的版本：`claude` 的版本加 SDK 的版本。 */
export function claudeVersionLabel(init: Pick<InitializeResult, "sdkVersion" | "cliVersion">): string | null {
  if (init.cliVersion === null && init.sdkVersion === null) return null;
  return `${init.cliVersion ?? "?"} (SDK ${init.sdkVersion ?? "?"})`;
}

/** 版本上用不了的原因（m4-spec 5.10）；能用时为 null。 */
export function claudeVersionProblem(init: InitializeResult, executable: string | null): { state: "error" | "not_installed"; message: string } | null {
  // 只接受协议 2（m5-spec 4.2）：碰到 1（或别的）报 runner 版本不对。
  if (init.protocolVersion !== CLAUDE_RUNNER_PROTOCOL_VERSION) {
    return {
      state: "error",
      message: `runner 版本不对，请在条目里重新安装（claude-runner 的协议版本是 ${init.protocolVersion}，核心要 ${CLAUDE_RUNNER_PROTOCOL_VERSION}）`,
    };
  }
  if (init.cliVersion === null) {
    return executable
      ? { state: "error", message: `条目指定的 claude 程序（${executable}）跑不起来，或者读不到它的版本` }
      : { state: "not_installed", message: "找不到 claude 程序：SDK 自带的没有装上，PATH 里也没有。请重新安装 Claude Agent SDK" };
  }
  if (compareVersions(init.cliVersion, CLAUDE_MIN_CLI_VERSION) < 0) {
    return { state: "error", message: `claude ${init.cliVersion} 低于最低要求的 ${CLAUDE_MIN_CLI_VERSION}（mcpServersDelivery: initialize 要这个版本），请升级` };
  }
  return null;
}

// ---------- 日志 ----------

/** 适配器用的日志接口；server 的 Logger（warn、error）直接满足它。和 adapter-codex 的一样。 */
export interface AdapterLogger {
  warn(msg: string, meta?: Record<string, unknown>): void;
  error?(msg: string, meta?: Record<string, unknown>): void;
  debug?(msg: string, meta?: Record<string, unknown>): void;
}

export const silentAdapterLogger: AdapterLogger = { warn: () => {} };

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}
