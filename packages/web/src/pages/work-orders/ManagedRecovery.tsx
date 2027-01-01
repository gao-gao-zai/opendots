// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { AgentTurn, ManagedOrder } from "@opendots/contracts";
import { Button } from "../../components/Button.tsx";
import { DayTime } from "./WorkOrderBits.tsx";

type Outcome = "not_sent" | "completed" | "stopped" | "unknown";
export function ManagedRecovery({ m, turn, disabled, compact, pendingBills, send }: {
  m: ManagedOrder; turn?: AgentTurn; disabled: boolean; compact: boolean; pendingBills: boolean;
  send: (payload: Record<string, unknown>) => void;
}) {
  const [outcome, setOutcome] = useState<Outcome>("unknown");
  const [note, setNote] = useState("");
  const [residual, setResidual] = useState("");
  const [next, setNext] = useState("");
  const rec = m.recovery;
  if (!rec || rec.confirmedAt) return null;
  const original = turn?.id === rec.turnId ? turn : undefined;
  // Historical attempts did not capture generation or native settlement evidence.
  // Keep their original owner verification route without fabricating a terminal.
  if (rec.generation === undefined && !rec.conclusion && !original?.recoveryNative?.conflict) {
    return <section className="notice" role="alert">
      <h3>旧版执行记录待核实</h3>
      <p>原轮次 <code>{rec.turnId}</code> · <DayTime iso={rec.detectedAt} />。旧版未保存完整原生回执。
        请先核对进程、产物、外部操作和完整账单。无法确定时保留限制。</p>
      {!compact && <Button disabled={disabled || !original?.spend || pendingBills} onClick={() => {
        if (!disabled && original?.spend && !pendingBills &&
            window.confirm("已核实原执行停止、产物、外部操作与账单？仅记录核对，不会重新执行。"))
          send({ action: "confirm_recovery", checked: true, revision: m.revision, turnId: rec.turnId,
            effectId: rec.effectId, expectedSeq: original.spend.seq });
      }}>我已核实原轮次</Button>}
    </section>;
  }
  const nextMs = next ? Date.parse(next) : NaN;
  const canSubmit = !disabled && !!original && !!note.trim() && note.length <= 500 &&
    (outcome === "unknown" ? Number.isFinite(nextMs) && nextMs > Date.now() :
      !!original.spend && !original.recoveryNative?.conflict && !pendingBills && (outcome !== "not_sent" || !!rec.notSent) &&
      (outcome !== "stopped" || !!residual.trim() && residual.length <= 500));
  return <section className="notice" role="alert">
    <h3>{rec.notSent ? "原尝试明确未发，等待已结束" : "上次执行结果待核实"}</h3>
    <p>原轮次 <code>{rec.turnId}</code> · <DayTime iso={rec.detectedAt} />。核实始终绑定原执行机和原尝试，不会重新调用。</p>
    {rec.conclusion && <p>最近核实：{rec.conclusion.note}。{rec.conclusion.nextCheckAt && <>下次核实 <DayTime iso={rec.conclusion.nextCheckAt} /></>}</p>}
    {!compact && <>
      <label>核实结论 <select value={outcome} disabled={disabled} onChange={e => setOutcome(e.target.value as Outcome)}>
        <option value="unknown">仍无法判定，保留限制</option><option value="not_sent">明确未发</option>
        <option value="completed">已完成</option><option value="stopped">部分完成或已停止</option>
      </select></label>
      <p>{outcome === "unknown" ? "保留费用预留、写锁和后续阻断。请留下下一次核实条件与时间。" :
        outcome === "not_sent" ? "须有平台未发凭据及零请求零费用；原进程退出后才可解除占用。" :
        outcome === "completed" ? "须核对同轮原生成功终态、产物与检查点；核实不会代替原验收。" :
        "须有同轮原生终态和残余变更清单；修复或补做需另提差异。费用不明时继续保留预留。"}</p>
      <label>核实依据与后续条件 <textarea maxLength={500} value={note} disabled={disabled} onChange={e => setNote(e.target.value)} /></label>
      {outcome === "unknown" && <label>下次核实时间 <input type="datetime-local" value={next} disabled={disabled} onChange={e => setNext(e.target.value)} /></label>}
      {outcome === "stopped" && <label>残余变更与影响 <textarea maxLength={500} value={residual} disabled={disabled} onChange={e => setResidual(e.target.value)} /></label>}
      {original?.recoveryNative && <p>同轮原生回执 · {original.recoveryNative.conflict ? "存在冲突，只能保留待核实" :
        original.recoveryNative.status === "completed" ? "已完成" : original.recoveryNative.status === "interrupted" ? "已中断" : "失败"} · <DayTime iso={original.recoveryNative.at} /></p>}
      {original?.nativeTurnId && <p>原生请求 <code>{original.nativeTurnId}</code></p>}
      <Button disabled={!canSubmit} onClick={() => {
        if (!canSubmit || !original) return;
        send({ action: "confirm_recovery", checked: true, revision: m.revision, turnId: rec.turnId,
          effectId: rec.effectId, expectedSeq: original.spend?.seq ?? null, conclusion: {
            outcome, note: note.trim(), ...(original.nativeTurnId && { nativeTurnId: original.nativeTurnId }),
            ...((original.checkpointCommit ?? original.checkpointUnchangedHead) && { checkpointCommit: original.checkpointCommit ?? original.checkpointUnchangedHead }),
            ...(outcome === "stopped" && { residualEffects: residual.trim() }),
            ...(outcome === "unknown" && { nextCheckAt: new Date(nextMs).toISOString() }),
          } });
      }}>保存核实结论</Button>
      <p>确认不会自动恢复、重发或判定通过。费用、原进程及检查点未收尾时仍不能放行。</p>
    </>}
  </section>;
}
