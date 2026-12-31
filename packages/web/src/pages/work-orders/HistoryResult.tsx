// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { historyResultAnswer, type WorkOrderDetail } from "@opendots/contracts";
import { Button } from "../../components/Button.tsx";
import { TextAreaRow } from "../../components/fields.tsx";

/** Existing authorized work-order snapshot only. There is no send-message or command hook. */
export function HistoryResult({ order, disconnected }: { order: WorkOrderDetail; disconnected: boolean }) {
  const [question, setQuestion] = useState(""), [asked, setAsked] = useState("");
  return <details className="fold">
    <summary>追问这个结果 · 只读核对</summary>
    <div className="fold-body goal-summary">
      <p>可询问哪些项通过、哪些仍待核对、证据为何不可用或费用是否结清。只读取本页当前获准事实；新要求请另建续作。</p>
      <TextAreaRow label="关于这个结果的问题" value={question} onChange={setQuestion} />
      <Button disabled={disconnected || !question.trim() || question.length > 1000} onClick={() => setAsked(question.trim())}>核对已知结果</Button>
      {disconnected ? <p role="status">连接已中断，以下为本页快照。重新连接并刷新后才能核对；不会恢复原工作。</p> :
        asked && <p role="status" className="msg-text">{historyResultAnswer(order, asked, order.goalCost)}</p>}
      <p className="muted">不会读取原报告或旧聊天，不调用模型，不恢复或重跑任务。</p>
    </div>
  </details>;
}
