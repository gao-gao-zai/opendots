// SPDX-License-Identifier: GPL-3.0-or-later
import type { CoordinationDiagnosis } from "@opendots/contracts";

/** Only this small projection is suitable for a model request. */
export function modelDiagnosis(d: CoordinationDiagnosis) {
  return { signals: d.signals, recheckCriteria: d.recheckCriteria, execution: d.execution?.status,
    check: d.execution?.checkStatus, checks: d.execution?.checks.slice(0, 24), actions: d.actions.map(a => a.kind), followUp: diagnosisFollowUp(d) };
}

/** Plain text for the owner. No raw report, log output or command lines. */
export function describeDiagnosis(d: CoordinationDiagnosis) {
  const followUp = diagnosisFollowUp(d);
  const lines = [d.summary, "本单持续职责 · " + followUp.kind, "下次复查 · " + followUp.nextCheck];
  if (d.signals.includes("failed")) lines.push("本版执行、检查或验收有失败记录，需核对后再继续。");
  for (const fact of d.facts) lines.push("已记录 · " + fact);
  const checks = d.execution?.checks.filter(c => c.status !== "passed") ?? [];
  for (const check of checks.slice(0, 12))
    lines.push("检查子项 " + check.number + " · " + check.status + " · " +
      (check.exitCode === null ? "无退出码" : "退出码 " + check.exitCode));
  if (checks.length > 12) lines.push("其余检查请在原轮次核对。");
  for (const note of d.uncertainties) lines.push("待核实 · " + note);
  if (d.recheckCriteria.length) lines.push("待核对验收项 · " + d.recheckCriteria.join("、"));
  for (const action of d.actions) lines.push("建议 · " + action.title + "（" + action.reason + "）");
  return lines.join("\n");
}

/** Constant vocabulary only: safe for the model and rebuilt each turn from this revision. */
export function diagnosisFollowUp(d: CoordinationDiagnosis) {
  if (d.signals.includes("unknown") || d.signals.includes("stale"))
    return { kind: "核实原轮次与来源", nextCheck: "原轮次、来源或本版修订变化后核对；不重发" };
  if (d.signals.includes("paused"))
    return { kind: "跟进暂停条件", nextCheck: "本人处理暂停和在途结果后核对；不自动恢复" };
  if (d.signals.includes("failed") || d.signals.includes("conflict"))
    return { kind: "诊断卡点并准备最小重验", nextCheck: "能区分原因的事实、平台检查或原要求变化后核对；新增轮次另行确认" };
  if (d.signals.includes("handoff"))
    return { kind: "准备最小交接", nextCheck: "本人核对来源及可分享摘要后继续；不转发原报告" };
  if (d.execution?.status === "running")
    return { kind: "跟进原执行回执", nextCheck: "原轮次或关联检查结束后核对；缺回执保持未知" };
  return { kind: "核对本版下一步与验收", nextCheck: "本单步骤、验收或授权状态变化后核对，保留原禁令" };
}
