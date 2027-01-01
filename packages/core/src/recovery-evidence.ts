// SPDX-License-Identifier: GPL-3.0-or-later
import type { AgentTurn, ManagedOrder, RecoveryConclusion } from "@opendots/contracts";

/** Evidence validation only. Identity, processes, costs and checkpoint effects remain caller gates. */
export function recoveryEvidenceProblem(turn: AgentTurn, recovery: NonNullable<ManagedOrder["recovery"]>,
  conclusion: RecoveryConclusion, writer: boolean): string | null {
  if (conclusion.outcome === "unknown") return !conclusion.nextCheckAt ? "请填写下一次核实时间" : null;
  if (turn.recoveryNative?.conflict) return "原生终态来源冲突，继续保留限制";
  if (conclusion.outcome === "not_sent") return recovery.notSent && !turn.nativeTurnId && turn.spend?.requests === 0 &&
    turn.spend.complete && turn.spend.costUsd === 0 && turn.spend.priceRef === "managed-not-sent"
      ? null : "缺少平台记录的明确未发及零费用证据";
  if (!turn.nativeTurnId || conclusion.nativeTurnId !== turn.nativeTurnId)
    return "原生请求编号不符，不能以本地失败推断原生终态";
  const native = turn.recoveryNative;
  if (native && (native.nativeTurnId !== turn.nativeTurnId || recovery.generation !== undefined && recovery.generation !== native.generation))
    return "原生终态与原尝试不匹配";
  const terminal = native?.status ?? (turn.status === "completed" && turn.report?.status === "done" ? "completed" : undefined);
  if (conclusion.outcome === "completed" && terminal !== "completed") return "缺少同轮原生成功终态";
  if (conclusion.outcome === "stopped" && (!conclusion.residualEffects ||
      !native || !["interrupted", "failed"].includes(native.status) && !["partial", "blocked"].includes(turn.report?.status ?? "")))
    return "请核对原生停止或部分完成的终态，并列出残余影响";
  const checkpoint = turn.checkpointCommit ?? turn.checkpointUnchangedHead;
  if (writer && (!checkpoint || conclusion.checkpointCommit !== checkpoint || turn.checkpointError))
    return "原写入轮次缺少可核对的检查点";
  return null;
}
