// SPDX-License-Identifier: GPL-3.0-or-later
// 检查命令在哪些情况下跑（m1-spec 6.4）：网页上的读法和文字。纯函数，便于测试。
// 规则和 contracts 的 checkRunOn 一致；网页不在运行时引入 contracts（只用类型），所以这里照抄默认值。
import type { CheckRunOn, CommandConfig } from "@opendots/contracts";

export const DEFAULT_RUN_ON: Readonly<CheckRunOn> = { afterReport: true, readOnlyAgents: false, beforeMerge: true };

/** 三个开关的文字，编辑器和审批卡共用。 */
export const RUN_ON_LABEL: Record<keyof CheckRunOn, { label: string; hint: string }> = {
  afterReport: { label: "每次交回汇报后跑", hint: "Agent 每一轮交回汇报后，在它的工作区里跑" },
  readOnlyAgents: { label: "只读 Agent 交回汇报后也跑", hint: "默认不跑；打开后在只读沙箱里跑，写不了工作区" },
  beforeMerge: { label: "合并前跑", hint: "合并分支前，在临时 worktree 里对合并结果跑" },
};

function pick(v: unknown): Partial<CheckRunOn> {
  if (!v || typeof v !== "object") return {};
  const o = v as Record<string, unknown>;
  const out: Partial<CheckRunOn> = {};
  for (const k of ["afterReport", "readOnlyAgents", "beforeMerge"] as const) {
    const x = o[k];
    if (typeof x === "boolean") out[k] = x;
  }
  return out;
}

/** 一条命令实际的运行时机：初始化命令为 null；早期没有记录的检查命令按默认值。 */
export function runOnOf(cfg: Pick<CommandConfig, "kind"> & { runOn?: unknown }): CheckRunOn | null {
  if (cfg.kind !== "check") return null;
  return { ...DEFAULT_RUN_ON, ...pick(cfg.runOn) };
}

/** 一句话说明：比如"每次交回汇报后（只读 Agent 也跑）、合并前"。 */
export function runOnText(r: CheckRunOn): string {
  const parts: string[] = [];
  if (r.afterReport) parts.push(r.readOnlyAgents ? "每次交回汇报后（只读 Agent 也跑）" : "每次交回汇报后（只读 Agent 不跑）");
  if (r.beforeMerge) parts.push("合并前");
  return parts.length > 0 ? parts.join("、") : "不自动跑";
}
