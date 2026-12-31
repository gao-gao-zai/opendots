// SPDX-License-Identifier: GPL-3.0-or-later
import type { ManagedOrder } from "@opendots/contracts";
import { DayTime } from "./WorkOrderBits.tsx";
import type { useAttemptEvidence } from "./AcceptanceChecks.tsx";

type Attempt = Pick<ReturnType<typeof useAttemptEvidence>, "turn" | "run">;
export function recoverySteps({ turn, run }: Attempt, pendingBills: number) {
  const steps: string[] = [];
  if (turn?.finishLost || turn?.recoveryCheckpointEffectId || turn?.status === "interrupted" || turn?.status === "failed")
    steps.push("先在原执行器时间线确认进程已停止，核对最后一次提交和外部操作的实际结果。未确认前请勿重发。");
  if (turn?.checkpointError || turn?.scope?.outOfScope.length)
    steps.push("对照原工作区检查未提交或越界的改动。先保留现场，再决定修订或人工恢复。");
  if (pendingBills) steps.push("有 " + pendingBills + " 轮费用待核对。查到完整账单后，在本单按原轮次补账。");
  if (run && run.status !== "running" && run.status !== "passed")
    steps.push("查看下方的失败命令与退出结果。核对环境和原因，修订后重新派发并用同一检查复验。");
  else if (turn?.status === "completed" && turn.report?.status !== "done")
    steps.push("原轮次没有完整报告。核对已有产物后，可在“修订或重做”补充缺口再确认派发。");
  return steps;
}

export function RecoveryGuide({ m, attempt, pendingBills }: { m: ManagedOrder; attempt: Attempt; pendingBills: number }) {
  const p = m.repair?.revision === m.revision ? m.repair : undefined;
  const steps = recoverySteps(attempt, pendingBills);
  if (!p && !steps.length && !m.repairUsed) return null;
  return <section className="goal-summary" aria-label="恢复与返工">
    {p?.state === "armed" && <p>已允许一次返工 · 有效至 <DayTime iso={p.expiresAt} />。仅在初次执行的指定检查返回退出码 1 时判定，未触发不会补发。暂停可撤销。</p>}
    {p?.state === "held" && <p>未自动返工 · {p.reason}。请人工核对。</p>}
    {m.repairUsed && <p>本项的一次返工额度已占用。原失败记录保留，不会再次自动尝试。再次失败时先核对新的区分性事实与费用，可在协调区的失败事实卡选择仅保留分析、由本人接管。</p>}
    {p?.failedCheck && <p>原检查 <code>{p.failedCheck}</code>{p.retryTurn && <> · 返工轮次 <code>{p.retryTurn}</code></>}</p>}
    {!!steps.length && <><strong>恢复前请核对</strong><ol>{steps.map(s => <li key={s}>{s}</li>)}</ol></>}
  </section>;
}
