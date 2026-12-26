// SPDX-License-Identifier: GPL-3.0-or-later
import type { CoordinationDiagnosis } from "@opendots/contracts";

/** Only this small projection is suitable for a model request. */
export function modelDiagnosis(d: CoordinationDiagnosis) {
  return { signals: d.signals, recheckCriteria: d.recheckCriteria, execution: d.execution?.status,
    check: d.execution?.checkStatus, checks: d.execution?.checks.slice(0, 24), actions: d.actions.map(a => a.kind) };
}

/** Plain text for the owner. No raw report, log output or command lines. */
export function describeDiagnosis(d: CoordinationDiagnosis) {
  const lines = [d.summary];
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
