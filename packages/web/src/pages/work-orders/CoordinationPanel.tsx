// SPDX-License-Identifier: GPL-3.0-or-later
import { useId, useState } from "react";
import { diagnosisCauseLabel, taskContinuation, taskCoordination, taskDuties, taskInvestigation, type CoordinationEvidence, type CoordinationRow, type WorkOrder } from "@opendots/contracts";
import { links } from "../../lib/router.ts";
import { Button } from "../../components/Button.tsx";
import { GoalDeliverySummary } from "./GoalDeliverySummary.tsx";
import { InvestigationContinuation } from "./InvestigationContinuation.tsx";

const labels: Record<CoordinationRow["state"], string> = {
  delivered: "已交付，可复核", canceled: "已取消", failed: "未通过", blocked: "受阻，需核对",
  waiting: "等待前置项", paused: "已暂停", ready: "依赖就绪，待人工确认", running: "已派发，待核对", review: "步骤已核对，待逐项验收",
};
const stepLabels = { done: "已核对", ready: "依赖就绪", waiting: "等待前置步骤", running: "执行中", blocked: "受阻" };

/** The editable worksheet remains separate from explicitly owner-confirmed revision material. */
function InvestigationWorksheet({ order, evidence, disconnected }: {
  order: WorkOrder; evidence?: CoordinationEvidence; disconnected: boolean;
}) {
  const worksheet = taskInvestigation(order, evidence);
  const fieldId = useId();
  const [draft, setDraft] = useState<{ source: string; text: string } | null>(null);
  const [notice, setNotice] = useState("");
  if (!worksheet) return null;
  const stale = !!draft && draft.source !== worksheet.sourceFingerprint;
  const blocked = disconnected || stale;
  const text = draft?.text ?? worksheet.text;
  const reset = () => { setDraft({ source: worksheet.sourceFingerprint, text: worksheet.text }); setNotice(""); };
  const copy = async () => {
    if (blocked) return;
    try { await navigator.clipboard.writeText(text); setNotice("已复制核对清单和下一步申请材料；尚未发送或修改任务。"); }
    catch { setNotice("未能自动复制，请选中清单文字手动复制。"); }
  };
  return <details className="fold">
    <summary>只读调查清单与下一步申请材料 · 可编辑复制</summary>
    <div className="fold-body goal-summary">
      <p>先核对能区分原因的事实。填写结果和依据编号后，可复制到原任务讨论或修订。编辑、复制和跨日接续均不解除连续失败拦截，也不启动付费轮次。</p>
      {stale && <p role="alert">要求、证据或预算已变化。原填写内容仅供比较，不能复制为当前清单；请重建后核对。</p>}
      <label htmlFor={fieldId}>本版调查清单（仅本页草稿，刷新后按当前记录重建）</label>
      <textarea id={fieldId} rows={18} value={text} disabled={blocked} onChange={event => {
        setDraft({ source: worksheet.sourceFingerprint, text: event.target.value }); setNotice("");
      }} />
      <Button viewOnly size="sm" disabled={blocked} onClick={() => { void copy(); }}>复制清单及申请材料</Button>
      <Button viewOnly size="sm" disabled={disconnected} onClick={reset}>按当前证据重建清单</Button>
      {notice && <p role="status">{notice}</p>}
    </div>
  </details>;
}

export function CoordinationPanel({ orders, evidence, disconnected, currentId, onAction }: {
  orders: readonly WorkOrder[]; evidence?: CoordinationEvidence | readonly CoordinationEvidence[]; disconnected: boolean;
  currentId?: string;
  onAction?: (row: CoordinationRow, kind: CoordinationRow["diagnosis"]["actions"][number]["kind"]) => void;
}) {
  const report = taskCoordination(orders, evidence);
  const followUp = taskDuties(orders, evidence);
  const evidences = !evidence ? [] : "workOrderId" in evidence ? [evidence] : evidence;
  if (!report) return null;
  return <details className="fold" open={!report.complete || report.rows.some(row => row.state === "blocked" || row.state === "failed") || undefined}>
    <summary>协调与综合交付报告 · {report.delivered}/{report.total} 项可复核</summary>
    <div className="fold-body goal-summary">
      <GoalDeliverySummary orders={orders} evidence={evidences} disconnected={disconnected} />
      <strong>{report.status}</strong>
      {disconnected && <p role="alert">实时状态中断，以下为最后已知状态，请刷新后再操作。</p>}
      <p>结论来自当前版本、步骤核对和验收记录。依赖就绪仅表示前置条件满足，执行器、权限、账单与平台审批仍由原入口复核。</p>
      {!report.complete ? <p role="alert">请刷新完整目标目录；缺项时不显示就绪建议，也不判断全部完成。</p> : <>
        <p role="status">协调待办 · {report.rows.reduce((n, row) => n + row.diagnosis.actions.length, 0)} 项待本人核对。状态或版本变化后自动重新生成，不启动模型或付费轮次。</p>
        <section className="card goal-summary" aria-label="持续协调职责队列">
          <strong>持续协调 · {followUp.duties.filter(d => d.state === "actionable").length} 项可办理 · {followUp.duties.filter(d => d.state === "waiting").length} 项等待条件</strong>
          <p>总 Dot 跟进先后和整体交付，专业 Dot 负责本单卡点与下一步。状态来自当前记录，刷新或重启后重新核对；不会启动模型或付费执行。</p>
          <ul>{followUp.duties.map(duty => <li key={duty.id}>
            <a className="link" href={links.workOrder(duty.workOrderId)}>{orders.find(o => o.id === duty.workOrderId)?.title} · 第 {duty.revision} 版</a>
            <strong> · {duty.title}</strong><p>{duty.reason}</p><p>下次复查 · {duty.nextCheck}</p>
            {!!duty.sourceIds.length && <p>相关前置项 · {duty.sourceIds.map(id => <a key={id} className="link" href={links.workOrder(id)}>{orders.find(o => o.id === id)?.title ?? "缺失项"} </a>)}</p>}
          </li>)}</ul>
        </section>
        {report.conflicts.map((conflict, i) => <p className="notice" role="status" key={i}>
          {conflict.ids.map(id => orders.find(o => o.id === id)?.title).join("、")} · {conflict.text}
        </p>)}
        <ol>{report.rows.map(row => <li key={row.id} className="goal-summary">
          <a className="link" href={links.workOrder(row.id)}>{row.title} · 第 {row.revision} 版</a> · <strong>{labels[row.state]}</strong>
          <p>{row.state === "delivered" ? "已完成并验收" : "记录中通过（当前有效性以上述结论为准）"} · {row.passed.length ? row.passed.join("、") : "暂无"}</p>
          {!!row.failed.length && <p>未通过 · {row.failed.join("、")}</p>}
          {!!row.unchecked.length && <p>未检查或待验收 · {row.unchecked.join("、")}</p>}
          {!!row.notApplicable.length && <p>不适用（已有条件与核对记录） · {row.notApplicable.join("、")}</p>}
          {row.reasons.map((reason, i) => <p role="status" key={i}>{reason}</p>)}
          {!!row.dependencies.length && <ul>{row.dependencies.map(dep => <li key={dep.id}>
            {dep.ready ? "前置已验收 · " : "前置未就绪 · "}<a className="link" href={links.workOrder(dep.id)}>{dep.title}</a>
          </li>)}</ul>}
          {!!row.steps.length && <details className="fold"><summary>单内步骤与就绪情况</summary>
            <ol className="fold-body">{row.steps.map(step => <li key={step.id}>{step.title} · {stepLabels[step.state]}<p>{step.reason}</p></li>)}</ol>
          </details>}
          <p>实质成果由本项“最小交付摘要”单独确认后供总 Dot 综合；没有许可时仅核对状态与验收，不转发原报告。</p>
          <p><strong>下一步 · </strong>{row.next}</p>
          <p>接续简报 · {taskContinuation(orders.find(o => o.id === row.id)!, evidences.find(e => e.workOrderId === row.id)).next}</p>
          {!!orders.find(o => o.id === row.id)?.managed?.history.length && <p>
            本单已有 {orders.find(o => o.id === row.id)!.managed!.history.length} 个旧版。修订时请在原单历史中比较范围、验收与禁止事项；旧版正文和批准不会自动用于本版。</p>}
          <section className="card goal-summary" aria-label={row.title + "的诊断与接续待办"}>
            <strong>本版证据诊断 · {row.diagnosis.summary}</strong>
            <p>当前卡点分类 · {diagnosisCauseLabel(row.diagnosis.cause)}</p>
            {row.diagnosis.facts.map((fact, i) => <p key={i}>{fact}</p>)}
            {row.diagnosis.uncertainties.map((fact, i) => <p className="notice" key={i}>待核实 · {fact}</p>)}
            {row.diagnosis.comparisons?.map(c => <p key={c.step} role="status">
              专业 Agent 步骤 {c.step} · {c.kind === "review" ? "独立审查" : "执行"} ·
              {c.verdict === "conflict" ? "结论冲突，按证据核对" : c.verdict === "unverified" ? "版本或收尾待核实" : "当前记录未发现相反结论"} ·
              {c.sameArtifact ? "产物已匹配" : "产物尚未匹配"} · 自述 {c.reportStatus ?? "未收到"} · 平台检查 {c.checkStatus ?? "未取得"}
              {c.turnId && <> · 轮次 <code>{c.turnId}</code></>}{c.checkRunId && <> · 检查 <code>{c.checkRunId}</code></>}
              {c.commit && <> · 产物 <code>{c.commit}</code></>}
            </p>)}
            {row.diagnosis.execution?.checks.map(check => <p key={check.number}>
              平台检查子项 {check.number} · {check.status}{check.exitCode !== null && <> · 退出码 {check.exitCode}</>}
            </p>)}
            {!!row.diagnosis.recheckCriteria.length && <p>需重新核对的原验收项 · {row.diagnosis.recheckCriteria.join("、")}</p>}
            <InvestigationContinuation key={row.id + ":" + row.revision} order={orders.find(o => o.id === row.id)!}
              evidence={evidences.find(e => e.workOrderId === row.id)} disconnected={disconnected} />
            <InvestigationWorksheet order={orders.find(o => o.id === row.id)!}
              evidence={evidences.find(e => e.workOrderId === row.id)} disconnected={disconnected} />
            <ul>{row.diagnosis.actions.map(action => <li key={action.kind}>
              <strong>{action.title}</strong><p>{action.reason}</p>
              {onAction && currentId === row.id && action.kind !== "handoff" ? <Button viewOnly size="sm" disabled={disconnected}
                onClick={() => onAction(row, action.kind)}>打开办理 · {action.title}</Button> :
                <a className="link" href={links.workOrder(row.id)}>到本项核对并办理</a>}
            </li>)}</ul>
            {row.state === "delivered" && orders.filter(o => o.managed?.dependsOn.includes(row.id)).map(downstream =>
              <p key={downstream.id}><a className="link" href={links.workOrder(downstream.id)}>接续 {downstream.title}：预览并确认最小交接摘要</a>
                （下游另行核对接单、来源版本和费用；不会传递原报告）</p>)}
          </section>
          <a className="link" href={links.workOrder(row.id)}>打开本项办理、原始报告与验收依据</a>
          {!!row.references.length && <details className="fold"><summary>按验收项查看证据引用</summary>
            <div className="fold-body">{row.references.map((ref, i) => <p key={i}>{ref.criterion}
              {ref.turnId && <> · 轮次 <code>{ref.turnId}</code></>}
              {ref.checkRunId && <> · 平台检查 <code>{ref.checkRunId}</code></>}
              {ref.commit && <> · 提交 <code>{ref.commit}</code></>}
              {ref.tree && <> · 文件树 <code>{ref.tree}</code></>}
            </p>)}</div>
          </details>}
        </li>)}</ol>
      </>}
    </div>
  </details>;
}
