// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 外部智能体 → Codex 卡片上"给 Dot 当大脑"那一行（m5-spec 3.3、11.2）：dotToolCheck 的结论（Codex 自带的命令、
// 改文件工具关没关干净），和"重新核对"按钮。
// 版本变了服务端自己重跑（Codex 条目探测后，按 settings.codex.defaultModel）。"重新核对"走单独的接口
// POST /runtimes/:id/dot-tool-check（A 块收尾）：不看存着的结论，按各个 Codex 大脑的 Dot 实际用的模型各核对一次，
// 等核对完才回，结论照常写进条目；不再重新检测 Codex。Dot 开会话前驱动还会按它实际用的模型再核对一次。
import type { AgentRuntime } from "@opendots/contracts";
import type { DotKind } from "../../lib/status.ts";
import { toolCheckText } from "../dots/brainCard.ts";

export const dotToolCheckText = {
  label: "给 Dot 当大脑",
  hint: "Codex 当 Dot 的大脑时，自带的命令、改文件工具要关掉。按你的 config.toml 在本机模拟核对；版本变了会自动重跑。",
  recheck: "重新核对",
  recheckNote: "不看上次的结论，按各个 Codex 大脑的 Dot 用的模型在本机重新核对（不调模型），每个模型几秒。",
  recheckBlocked: "Codex 能用以后才能核对：先装好、登录，再点上面的“检测”。",
  rechecking: "正在按 Dot 用的模型重新核对……",
} as const;

/** 现在能不能点"重新核对"：服务端要条目能用、知道版本（否则 409）。 */
export function canRecheckDotTools(rt: Pick<AgentRuntime, "status">): boolean {
  return rt.status.state === "ready" && !!rt.status.version;
}

/** 只有启用着的 Codex 条目有这一行。 */
export function showDotToolCheck(rt: Pick<AgentRuntime, "kind" | "enabled"> & Partial<Pick<AgentRuntime, "machineId">>): boolean {
  // 服务器上的 Codex 不能给 Dot 当大脑（m7-spec 1.2），不核对
  return rt.kind === "codex" && rt.enabled && !rt.machineId;
}

/** 这一行的状态点和文字。probing：刚点了检测、结果还没回来；rechecking：点了"重新核对"、还没核对完。 */
export function dotToolCheckView(rt: Pick<AgentRuntime, "status">, probing: boolean, rechecking = false): { kind: DotKind; text: string } {
  if (rechecking) return { kind: "todo", text: dotToolCheckText.rechecking };
  if (probing) return { kind: "todo", text: "正在重新检测 Codex，检测完自动核对……" };
  if (rt.status.state !== "ready") return { kind: "idle", text: "Codex 能用以后会自动核对" };
  const c = rt.status.dotToolCheck ?? null;
  if (!c) return { kind: "wait", text: "还没有这个版本的核对结论：检测完会自动核对，要一会儿；一直没有就点“重新核对”" };
  if (c.version && rt.status.version && c.version !== rt.status.version) {
    return { kind: "wait", text: `核对的是 Codex ${c.version}，现在是 ${rt.status.version}：会自动重跑，一直没变就点“重新核对”` };
  }
  const t = toolCheckText(c);
  const model = c.model ? `；按模型 ${c.model} 核对` : "";
  return { kind: t.ok ? "run" : "err", text: `${t.text}${model}${t.next ? `。${t.next}` : ""}` };
}
