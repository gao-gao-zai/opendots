// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 外部智能体 → Codex 卡片上"给 Dot 当大脑"那一行（m5-spec 3.3、11.2）：dotToolCheck 的结论（Codex 自带的命令、
// 改文件工具关没关干净），和"重新核对"按钮。
// 服务端没有单独重跑核对的接口：核对由 Codex 条目的探测触发（探测结果整份替换条目状态、旧结论没了，server 的
// CodexDotToolChecker.noteRuntime 看到可用、有版本、没有这个版本的结论，就按 settings.codex.defaultModel 重跑一次）。
// 所以"重新核对"就是重新检测 Codex；检测完结论会先空一会儿，核对完再回来。Dot 开会话前驱动还会按它实际用的模型再核对一次。
import type { AgentRuntime } from "@opendots/contracts";
import type { DotKind } from "../../lib/status.ts";
import { toolCheckText } from "../dots/brainCard.ts";

export const dotToolCheckText = {
  label: "给 Dot 当大脑",
  hint: "Codex 当 Dot 的大脑时，自带的命令、改文件工具要关掉。按你的 config.toml 在本机模拟核对；版本变了会自动重跑。",
  recheck: "重新核对",
  recheckNote: "会先重新检测 Codex，检测完自动重跑核对，要几十秒。",
} as const;

/** 只有启用着的 Codex 条目有这一行。 */
export function showDotToolCheck(rt: Pick<AgentRuntime, "kind" | "enabled">): boolean {
  return rt.kind === "codex" && rt.enabled;
}

/** 这一行的状态点和文字。probing：刚点了检测、结果还没回来。 */
export function dotToolCheckView(rt: Pick<AgentRuntime, "status">, probing: boolean): { kind: DotKind; text: string } {
  if (probing) return { kind: "todo", text: "正在重新检测 Codex，检测完自动核对……" };
  if (rt.status.state !== "ready") return { kind: "idle", text: "Codex 能用以后会自动核对" };
  const c = rt.status.dotToolCheck ?? null;
  if (!c) return { kind: "wait", text: "还没有这个版本的核对结论：检测完会自动核对，要一会儿；一直没有就点“重新核对”" };
  if (c.version && rt.status.version && c.version !== rt.status.version) {
    return { kind: "wait", text: `核对的是 Codex ${c.version}，现在是 ${rt.status.version}：会自动重跑，一直没变就点“重新核对”` };
  }
  const t = toolCheckText(c);
  const model = c.model ? `；按模型 ${c.model} 核对` : "";
  return { kind: t.ok ? "run" : "err", text: `${t.text}${model}` };
}
