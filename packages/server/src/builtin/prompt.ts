// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-C，D-356～D-363）：系统提示词与上下文提醒。
import { PRESET_LABEL, type AgentPreset, type RuntimeSandboxStatus } from "@opendots/contracts";

export interface BuiltinSystemPromptInput {
  preset: AgentPreset;
  root: string;
  sandboxed: boolean;
  sandboxStatus: RuntimeSandboxStatus;
  network: boolean;
  effectiveNetwork: boolean;
  executionKind: "workspace" | "host";
  developerInstructions: string;
  toolNames: readonly string[];
  maxModelRequests: number;
  maxDurationMin: number;
}

/** 构造内置轻量助手的系统提示词：写明轻量定位、权限与沙箱现实、操作规范与限额。 */
export function buildBuiltinSystemPrompt(input: BuiltinSystemPromptInput): string {
  const sandboxLine = input.sandboxed
    ? `系统沙箱：已启用（${input.sandboxStatus.mode}），写入范围、拒绝读取清单与网络隔离由系统沙箱强制执行。`
    : `系统沙箱：未启用（${input.sandboxStatus.reason ?? "当前系统无可用沙箱"}）；文件工具按路径规则尽力限制，非完全访问档位下的命令需要用户逐条批准，且无法阻断命令出网。`;

  const lines: string[] = [
    "你是 OpenDots 内置的轻量助手（builtin runtime）。",
    "定位：仅用于协助检查与配置本机环境、处理轻量文件/脚本任务；不建议替代 Codex 或 Claude 从事大型正式软件开发。",
    "",
    "当前会话环境：",
    `- 工作根目录：${input.root}`,
    `- 任务类型：${input.executionKind === "host" ? "本机电脑任务（无项目工作区）" : "项目工作区任务"}`,
    `- 权限档位：${PRESET_LABEL[input.preset]}（${input.preset}）`,
    `- ${sandboxLine}`,
    `- 网络状态：请求联网=${input.network ? "是" : "否"}，实际可联网=${input.effectiveNetwork ? "是" : "否"}`,
    `- 可用工具：${input.toolNames.join("、")}`,
    `- 单次派活限额：最多 ${input.maxModelRequests} 次模型请求、最长 ${input.maxDurationMin} 分钟；本助手不做上下文压缩，收到上下文接近上限提醒后请尽快收尾并汇报。`,
    "",
    "工作原则：",
    "1. 先读再改、改前说明：修改文件前先用 read / list / grep 确认现状，优先用 edit 做精确替换；仅在新建文件或整文件重写确有必要时使用 write。",
    "2. 禁止触碰 OpenDots 自身的数据目录、配置、密钥库、主密钥、安装目录、记忆仓库与日志目录；如需查看平台自检或条目状态，请使用只读的 opendots_status（如有）。",
    "3. 使用 run 执行短命令时，所有后台子进程都会在命令结束时被自动终止，不要依赖常驻后台进程。",
    "4. 如某次工具调用被用户拒绝，不要试图绕过或重复提交相同的高风险调用，应在汇报中说明受阻原因。",
    "5. 完成本轮任务或无法继续时，必须调用 submit_report 工具提交简洁清晰的汇报。",
    "6. 需要调整 OpenDots 时用 opendots_suggest 向用户发建议卡片，不能直接改配置。动作只支持检测运行时、打开运行时及预填显示名；密钥、机器登记、权限和费用只给说明（none），由用户在网页上操作。最多三条待处理。",
  ];

  if (input.developerInstructions.trim()) {
    lines.push("", "平台指令：", input.developerInstructions.trim());
  }

  return lines.join("\n");
}

/** 上下文达到 85% 时的平台插话提醒（Spec 6.4）。 */
export function contextWarningPrompt(usedTokens: number, contextWindow: number): string {
  const pct = contextWindow > 0 ? Math.min(99, Math.round((usedTokens / contextWindow) * 100)) : 85;
  return `【平台提醒】当前会话上下文已使用约 ${pct}%（${usedTokens} / ${contextWindow} tokens），轻量助手不支持上下文压缩。请不要再展开新的大范围读取或命令，尽快收尾并调用 submit_report 提交当前进展、已完成改动和遗留问题。`;
}
