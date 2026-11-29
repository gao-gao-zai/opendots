// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的外部智能体条目（m7-spec 8.1、13.2）：Codex@gpu1、Claude@gpu1，机器连上、检测过后自动建，source 是 machine。
// 卡片上只能改启用开关、单价和 remote 的三项设置（程序路径、配置目录、Claude 的"读服务器上的用户设置"）；
// 没有模型接口、密钥、启动命令，不能改名、不能删、不在本机装（core 的 runtime.update、runtime.delete、runtime.install）。纯函数。
import { posixAbsPathProblem } from "@opendots/contracts";
import type { AgentRuntime, RuntimeRemote } from "@opendots/contracts";

export const remoteRtText = {
  groupLocal: "本机",
  groupEmpty: "这台服务器上还没有条目：连上、检测过后自动建“Codex@名字”“Claude@名字”。",
  groupOffline: "连不上时用不了这台服务器上的条目，检测结果是上一次的。",
  machineLink: "去机器页",
  executable: "程序路径",
  executableHint: (kind: string) => `服务器上 ${kind} 的绝对路径。为空用检测到的（服务器的 PATH 和机器设置里的路径）`,
  configDir: (kind: AgentRuntime["kind"]) => (kind === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"),
  configDirHint: (kind: AgentRuntime["kind"]) =>
    kind === "claude" ? "服务器上的绝对路径。为空用服务器默认的 ~/.claude" : "服务器上的绝对路径。为空用服务器默认的 ~/.codex",
  readUserSettings: "读服务器上的用户设置",
  readUserSettingsHint: "开了就读服务器上 ~/.claude（或上面的目录）里你的 settings.json、CLAUDE.md；关着只用 OpenDots 给的设置",
  noModelApi: "登录、模型接口和密钥由你在服务器上管（推荐 CC Switch），这里不填；改了路径、目录会重新检测。",
} as const;

/** 服务器上的条目。 */
export function isRemoteRuntime(rt: Pick<AgentRuntime, "source" | "machineId">): boolean {
  return rt.source === "machine" || (rt.machineId ?? null) !== null;
}

/** 条目现在的 remote 设置；没有（老数据）时按种类补默认的（Claude 要选读不读用户设置，默认不读）。 */
export function remoteOf(rt: Pick<AgentRuntime, "kind" | "remote">): RuntimeRemote {
  return rt.remote ?? { executable: null, configDir: null, readUserSettings: rt.kind === "claude" ? false : null };
}

/** 改一项 remote：整个 remote 一起交（runtime.update 的 remote 是整段替换）。 */
export function remotePatch(rt: Pick<AgentRuntime, "kind" | "remote">, patch: Partial<RuntimeRemote>): { remote: RuntimeRemote } {
  return { remote: { ...remoteOf(rt), ...patch } };
}

/** 程序路径、配置目录：空的合格（用默认的），填了要是服务器上的 posix 绝对路径。 */
export function remotePathProblem(text: string): string | null {
  const v = text.trim();
  return v === "" ? null : posixAbsPathProblem(v);
}
