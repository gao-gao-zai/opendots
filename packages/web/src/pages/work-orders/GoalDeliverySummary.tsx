// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { goalDelivery, type CoordinationEvidence, type WorkOrder } from "@opendots/contracts";
import { Button } from "../../components/Button.tsx";
import { links } from "../../lib/router.ts";

/** Local facts remain readable offline. Reading or copying cannot dispatch or approve work. */
export function GoalDeliverySummary({ orders, evidence, disconnected }: {
  orders: readonly WorkOrder[]; evidence: readonly CoordinationEvidence[]; disconnected: boolean;
}) {
  const report = goalDelivery(orders, evidence);
  const [notice, setNotice] = useState("");
  if (!report) return null;
  return <section className="card goal-summary" aria-label="结果、问题与下一步">
    <strong>{report.status} · {report.delivered}/{report.total} 项当前可复核</strong>
    <p>{report.financialStatus}</p>
    {disconnected && <p role="status">离线快照，仅供核对；主控是否继续处理未知。重新连接后核对当前许可与回执。</p>}
    {!report.complete && <p>目录不完整，暂不合成成果或建议新动作。</p>}
    <ol>{report.items.map(item => <li key={item.id} className="goal-summary">
      <a className="link" href={links.workOrder(item.id)}>{item.title} · 第 {item.revision} 版</a>
      <p>{item.state === "delivered" ? "本项已验收；可保留这部分交付" : item.analysisOnly ? "仅交付分析，修复未完成；等待本人决定" : "本项尚未完成"}</p>
      {!!item.checksPassed.length && <p>平台检查已有通过依据 · {item.checksPassed.join("、")}</p>}
      {!!item.ownerAccepted.length && <p>本人已认可 · {item.ownerAccepted.join("、")}</p>}
      {!!item.humanDecision.length && <p>待本人判断 · {item.humanDecision.join("、")}</p>}
      {!!item.failed.length && <p>未通过 · {item.failed.join("、")}</p>}
      {!!item.unavailable.length && <p role="status">依据已清除或过期 · {item.unavailable.join("、")}；历史通过不计入当前交付。</p>}
      <p>下一步 · {item.next}</p>
      <details className="fold"><summary>核实时间、费用与未解决问题</summary><div className="fold-body">
        <p>最后可核实记录 · {item.lastVerifiedAt ? new Date(item.lastVerifiedAt).toLocaleString() : "未取得可核实时间"}</p>
        <p>可见轮次已知费用 · {item.cost.knownUsd === null ? "未知" : item.cost.knownUsd + " 美元"} · {item.cost.state === "unknown" ? "待对账" : "已有计量"}</p>
        <p>{item.cost.note}</p>{item.unknowns.map((text, i) => <p key={i}>{text}</p>)}
      </div></details>
      {item.analysis && <details className="fold"><summary>已整理的分析与人工接管路径</summary><div className="fold-body goal-summary">
        <p className="msg-text">{item.analysis}</p>
        <Button viewOnly size="sm" onClick={() => {
          void navigator.clipboard.writeText(item.analysis!).then(() => setNotice("已复制分析；未更改原任务或授权。"),
            () => setNotice("未能自动复制，请选中分析正文复制。"));
        }}>复制已整理分析</Button>
        <a className="link" href={links.workOrder(item.id)}>到原项选择“仅保留分析，由本人接管”</a>
        <p>无需填写调查报告即可阅读或保留分析。接管后仍核对在途动作和费用；暂停本项不证明全部外部进程已停止。</p>
      </div></details>}
    </li>)}</ol>
    {notice && <p role="status">{notice}</p>}
  </section>;
}
