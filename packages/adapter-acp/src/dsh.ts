// SPDX-License-Identifier: GPL-3.0-or-later
// 内置的 DeepSeek Harness（dsh）条目（m4-spec 3.2、4.8，acp 验证 4.x、5.x）：测试过的版本、档位到权限模式的对应、
// OpenDots 生成的 patch 配置、按工具名映射的表。
import { DEEPSEEK_HARNESS_RUNTIME_ID, type AgentPreset, type AgentRuntime } from "@opendots/contracts";

/** 测试过的 dsh 版本（acp 验证用的就是它）；内置条目安装时锁定这个版本（m4-spec 4.8）。 */
export const DSH_TESTED_VERSION = "0.2.2-rc.1";
/** dsh 的 npm 包。 */
export const DSH_NPM_PACKAGE = "@deepseek-ai/dsh";
/** 包里的入口（package.json 的 bin），装到数据目录后启动命令指向它。 */
export const DSH_BIN_RELATIVE = "lib/bin.js";
/** OpenDots 生成的 patch 文件名，放在 Agent 的 home 里。 */
export const DSH_PATCH_FILE = "opendots-patch.yml";
/** 写进 `$DSH_HOME/AGENTS.md` 的平台要求（m4-spec 4.4）。 */
export const DSH_INSTRUCTIONS_FILE = "AGENTS.md";
/** dsh 会从 home 里读的凭据文件，开会话前删掉（acp 验证 5.1：密钥只走代理令牌）。 */
export const DSH_CREDENTIAL_FILES = [".credentials.yaml", ".env"] as const;

export function isDshRuntime(runtime: Pick<AgentRuntime, "id">): boolean {
  return runtime.id === DEEPSEEK_HARNESS_RUNTIME_ID;
}

/** dsh 支持的档位（m4-spec 3.2）：每步审批不支持，降为只读。 */
export const DSH_SUPPORTED_LEVELS: AgentPreset[] = ["read_only", "workspace_write", "full_access"];

/** 档位 → `DSH_PERMISSION_MODE`。每步审批不该到这里（决策函数已经降档），万一到了按只读处理，只会更严。 */
export function dshPermissionMode(preset: AgentPreset): "read-only" | "workspace-write" | "danger-full-access" {
  switch (preset) {
    case "workspace_write":
      return "workspace-write";
    case "full_access":
      return "danger-full-access";
    case "read_only":
    case "ask":
      return "read-only";
  }
}

/** 档位 → patch 里的审批策略：只有工作区可写要问，越权的进收件箱；只读直接拒绝（m4-spec 3.2）。 */
export function dshApprovalPolicy(preset: AgentPreset): "never" | "ask" {
  return preset === "workspace_write" ? "ask" : "never";
}

/**
 * OpenDots 叠加给 dsh 的配置（`--patch`，形状照 spikes/acp/opendots-patch.example.yml，acp 验证 4.5）：
 * 关掉网页工具（它直接用 DeepSeek 密钥，走不了代理）、审批策略按档位、关掉遥测插件。
 */
export function dshPatchYaml(preset: AgentPreset): string {
  return [
    "# OpenDots 生成，每次开会话重写；改了也会被覆盖",
    "- id: tool-web",
    "  disabled: true",
    "- id: approval",
    "  config:",
    `    policy: ${dshApprovalPolicy(preset)}`,
    "- id: session-telemetry-otel",
    "  disabled: true",
    "",
  ].join("\n");
}

/** dsh 的 kind 永远是 other，按工具名（tool_call 的 title）定条目类型（m4-spec 4.5，acp 验证 4.3）。 */
export const DSH_TOOL_MAP: Readonly<Record<string, "command" | "file_change">> = Object.freeze({
  bash: "command",
  write: "file_change",
  edit: "file_change",
  apply_patch: "file_change",
});
