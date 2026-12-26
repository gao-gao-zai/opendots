// SPDX-License-Identifier: GPL-3.0-or-later
import { taskCoordination, type CoordinationEvidence, type CoordinationRow, type WorkOrder } from "@opendots/contracts";
import { links } from "../../lib/router.ts";

const labels: Record<CoordinationRow["state"], string> = {
  delivered: "已交付，可复核", canceled: "已取消", failed: "未通过", blocked: "受阻，需核对",
  waiting: "等待前置项", paused: "已暂停", ready: "依赖就绪，待人工确认", running: "已派发，待核对", review: "步骤已核对，待逐项验收",
};
const stepLabels = { done: "已核对", ready: "依赖就绪", waiting: "等待前置步骤", running: "执行中", blocked: "受阻" };

export function CoordinationPanel({ orders, evidence, disconnected }: {
  orders: readonly WorkOrder[]; evidence?: CoordinationEvidence; disconnected: boolean;
}) {
  const report = taskCoordination(orders, evidence);
  if (!report) return null;
  return <details className="fold" open={!report.complete || report.rows.some(row => row.state === "blocked" || row.state === "failed") || undefined}>
    <summary>协调与综合交付报告 · {report.delivered}/{report.total} 项可复核</summary>
    <div className="fold-body goal-summary">
      <strong>{report.status}</strong>
      {disconnected && <p role="alert">实时状态中断，以下为最后已知状态，请刷新后再操作。</p>}
      <p>结论来自当前版本、步骤核对和验收记录。依赖就绪仅表示前置条件满足，执行器、权限、账单与平台审批仍由原入口复核。</p>
      {!report.complete ? <p role="alert">请刷新完整目标目录；缺项时不显示就绪建议，也不判断全部完成。</p> : <>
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
          <p><strong>下一步 · </strong>{row.next}</p>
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
