// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 详情里外部大脑那一块的文字（m5-spec 2.11、2.12、2.16、11.2）：大脑卡片的进程、自检、核对、如实标注的标签；
// 用量的"准确 / 估计"；压缩记录是谁、怎么压缩的。组件只管显示，这些都能单测。
import { toolCheckProblemText, type DotCompactionListItem, type DotSession, type DotToolCheck, type DotToolCheckFailure } from "@opendots/contracts";
import type { BrainGuarantee, DotBrainView } from "../../api/dotBrain.ts";
import { friendlyTime } from "./time.ts";

/** 一条规则能保证到什么程度（D-147）。 */
export const GUARANTEE_TEXT: Record<BrainGuarantee, string> = {
  platform: "平台强制",
  best_effort: "尽力而为",
  partial: "部分平台强制",
  not_applicable: "不适用",
};

/** 大脑的名字（重试那句话用）。 */
const BRAIN_NAME: Record<DotBrainView["brain"]["kind"], string> = { codex: "Codex", claude: "Claude" };

/**
 * 进程那一行："在跑 · 这一轮在进行"、"正在启动"、"没在跑"、"出错后重试中：……"、"接口出错，Claude 正在自己重试"。
 * tone 给状态点的颜色（wait 是琥珀色的提醒）。
 */
export function brainProcessLine(
  v: Pick<DotBrainView, "process" | "turnActive" | "lastError" | "retrying"> & { brain?: Pick<DotBrainView["brain"], "kind"> },
): { text: string; tone: "run" | "wait" | "err" | "idle" } {
  // 退避重起时 lastError 有值（m5-spec 2.14）：进程没在跑或正在起来，就是在重试
  if (v.lastError && v.process !== "running") return { text: `出错后重试中：${v.lastError}`, tone: "err" };
  // 大脑自己在重试接口错误（m5-spec 4.11）：进程在跑，但这一轮卡在接口上，最长约 3 分钟才放弃
  if (v.process === "running" && v.retrying) {
    const who = v.brain ? BRAIN_NAME[v.brain.kind] : "大脑";
    return { text: `接口出错，${who} 正在自己重试（第 ${v.retrying.attempt} 次，最长约 3 分钟）`, tone: "wait" };
  }
  if (v.process === "running") return { text: v.turnActive ? "进程在跑，这一轮在进行" : "进程在跑，空闲", tone: "run" };
  if (v.process === "starting") return { text: "进程正在启动", tone: "wait" };
  return { text: "进程没在跑（空闲时会停掉，有事再起来接着原来的会话）", tone: "idle" };
}

/** 开线程后的自检（m5-spec 3.4、4.4）。 */
export function selfCheckText(c: DotBrainView["selfCheck"]): { text: string; ok: boolean | null } {
  if (!c) return { text: "还没有自检（进程起来、开会话时才查）", ok: null };
  if (c.ok) return { text: `自检通过：只看得到 OpenDots 的 ${c.visibleTools.length} 个工具`, ok: true };
  return { text: `自检没通过：${c.message ?? "看到的工具不对"}`, ok: false };
}

/**
 * 核对没过时先做什么，按没过的种类分（网页审查 F-04）：多出了自带工具的去配置里关掉；没跑成的重新核对；
 * 核对用的提供方、权限配置没生效的先看 config.toml。没有种类的旧结论照"多出了自带工具"写。
 */
const TOOL_CHECK_NEXT: Record<DotToolCheckFailure, string> = {
  extra_tools: "在 Codex 的配置里关掉它，再“重新核对”",
  dot_tools: "点“重新核对”再试一次；还是这样，这个版本的 Codex 不能当 Dot 的大脑",
  provider: "看看你的 config.toml 里的 profile 和 model_provider（核对要把模型提供方临时换成本机的假服务），改好后点“重新核对”",
  sandbox: "看看你的 config.toml 里改权限的设置（permissions、default_permissions），改好后点“重新核对”",
  not_run: "点“重新核对”再试一次",
};

/** Codex 条目的 dotToolCheck 结论（m5-spec 3.3）；没过的另给 next：先做什么。 */
export function toolCheckText(c: DotToolCheck | null): { text: string; ok: boolean | null; next?: string } {
  if (!c) return { text: "还没核对过自带工具能不能关掉（到设置的“外部智能体”里点 Codex 的“重新核对”）", ok: null };
  const v = c.version ? `Codex ${c.version}` : "Codex";
  if (c.ok) return { text: `${v} 按你的配置在本机模拟核对过，只剩 Dot 的工具（${friendlyTime(c.checkedAt)}）`, ok: true };
  return { text: `${toolCheckProblemText(c)}（${friendlyTime(c.checkedAt)}）`, ok: false, next: TOOL_CHECK_NEXT[c.failure ?? "extra_tools"] };
}

/** D-308 的退路模式（第 16 节第 23 题）：running 是正在跑的会话就在退路模式上，否则是下次开会话会用。 */
export function fallbackModeText(running: boolean): string {
  return `${running ? "退路模式" : "开会话时用退路模式"}：不执行命令只靠提示词（你勾了“我知道它可能执行只读命令”），自带工具被调用只记下来、不暂停`;
}

/** 大脑的版本：运行时报的优先，没有用条目探测到的。 */
export function brainVersion(v: Pick<DotBrainView, "version" | "runtime">): string | null {
  return v.version ?? v.runtime?.version ?? null;
}

/** 用量读数的标记（m5-spec 2.11）："准确"或"估计"。 */
export function usageQualityText(q: "exact" | "estimate"): string {
  return q === "exact" ? "准确" : "估计";
}

/**
 * 头部用量的读数和它的质量：外部大脑读 DotSession.usage（运行时记的，带 quality），API 大脑读 lastContextTokens
 * （contextTokensEstimated 为真是平台估的）。都没有时为 null。
 */
export function sessionUsageReading(
  s: Pick<DotSession, "brain" | "usage" | "lastContextTokens" | "contextTokensEstimated"> | null | undefined,
): { tokens: number; quality: "exact" | "estimate" } | null {
  if (!s) return null;
  if (s.brain.kind !== "api" && s.usage) return { tokens: s.usage.tokens, quality: s.usage.quality };
  if (s.lastContextTokens === null || s.lastContextTokens === undefined) return null;
  return { tokens: s.lastContextTokens, quality: s.contextTokensEstimated ? "estimate" : "exact" };
}

/**
 * 压缩记录是谁、怎么压缩的（m5-spec 2.12、11.2）："OpenDots 主动压缩"（native）、"对方自动压缩（没有先存记忆）"（by brain）、
 * "新开会话接替"（handover）。API 大脑的老办法（in_prefix、serialized、没记 method 的）是"OpenDots 压缩，换成新会话"。
 */
export function compactionMethodText(c: Pick<DotCompactionListItem, "method" | "by">): string {
  if (c.by === "brain") return "对方自动压缩（没有先存记忆）";
  if (c.method === "native") return "OpenDots 主动压缩";
  if (c.method === "handover") return "新开会话接替";
  return "OpenDots 压缩，换成新会话";
}
