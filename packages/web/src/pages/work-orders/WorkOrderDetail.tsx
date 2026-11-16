// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单详情（m2-spec 8.2）：描述、验收标准、计划（每步的依赖和负责的 Agent）、结果、待决策问题、引用、
// 原样转交的报告（展开看全文）、相关的 Dot 消息、名下的 Agent 和信息搜集任务；可以取消（写理由）。
import { useState } from "react";
import type { ReactNode } from "react";
import type { ForwardedReportRef, WorkOrderDetail as Detail } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useTurnReport, useWorkOrder } from "../../api/queries.ts";
import { DotMailCard, RefsView } from "../../components/DotMailCard.tsx";
import { AgentLink, DotLink, WorkOrderLink } from "../../components/links.tsx";
import { ConfirmButton, Empty, ErrorBox, Loading, MetaLine, StatusBadge, Time } from "../../components/ui.tsx";
import { dependencyLabel, planDependencies } from "../../lib/plan.ts";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE } from "../../lib/status.ts";
import { agentStatus, label, planStepStatus, reportStatus, workOrderOrigin, workOrderStatus, workOrderTrigger } from "../../i18n/zh.ts";
import { InfoTaskList } from "../info/InfoBits.tsx";
import { PlanProgress, WorkOrderTags } from "./WorkOrderBits.tsx";
import { stallText } from "./workOrders.ts";

/** 原样转交的一份报告：展开时才拉全文（GET /agents/:id/turns/:turnId/report）。 */
function ForwardedReport({ r, index }: { r: ForwardedReportRef; index: number }) {
  const [open, setOpen] = useState(false);
  const report = useTurnReport(r.agentId, r.turnId, open);
  const rep = report.data?.report ?? null;
  return (
    <details className="fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        第 {index} 份 · 来自 <AgentLink agentId={r.agentId} />
        {rep && <span className="muted small"> · {label(reportStatus, rep.status)}</span>}
      </summary>
      <div className="fold-body">
        {open && report.isPending && <Loading />}
        <ErrorBox error={report.error} />
        {rep && (
          <>
            <div className="msg-text">{rep.summary}</div>
            {rep.changes && <div className="msg-text small"><strong>改动：</strong>{rep.changes}</div>}
            {rep.openIssues && <div className="msg-text small"><strong>遗留问题：</strong>{rep.openIssues}</div>}
            {rep.decisionsNeeded && <div className="msg-text small"><strong>待决策：</strong>{rep.decisionsNeeded}</div>}
          </>
        )}
        {report.data?.fullText && (
          <details className="fold">
            <summary>汇报全文</summary>
            <div className="fold-body msg-text">{report.data.fullText}</div>
          </details>
        )}
        {report.data && !rep && !report.data.fullText && <span className="muted">这一轮没有汇报</span>}
        <div className="small">
          <a href={links.agent(r.agentId)}>到 Agent 的时间线看这一轮</a>
        </div>
      </div>
    </details>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="section">
      <h3 className="section-head">{title}</h3>
      {children}
    </section>
  );
}

function CancelBox({ wo }: { wo: Detail }) {
  const [reason, setReason] = useState("");
  const cancel = useCommand(() => commands.workOrderCancel(wo.id, reason.trim()), {
    invalidate: () => [qk.workOrder(wo.id), qk.workOrders({})],
  });
  if (WORK_ORDER_DONE.includes(wo.status)) return null;
  return (
    <Section title="取消">
      <div className="form">
        <label className="field">
          <span>理由（可选，会告诉办理的 Dot{wo.issuerDotId ? "和下单的总 Dot" : ""}）</span>
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        <div className="actions-row">
          <ConfirmButton confirmText="确认取消任务单" disabled={cancel.isPending} onConfirm={() => cancel.mutate()}>
            取消任务单
          </ConfirmButton>
          <span className="muted small">名下的 Agent 收尾后归档，挂着的信息搜集任务会停下</span>
        </div>
        <ErrorBox error={cancel.error} />
      </div>
    </Section>
  );
}

function DetailBody({ wo }: { wo: Detail }) {
  const stall = stallText(wo);
  const agentsById = new Map(wo.agents.map((a) => [a.id, a]));
  return (
    <>
      <div className="column-head" style={{ flexWrap: "wrap" }}>
        <h1 style={{ minWidth: 0 }}>{wo.title}</h1>
        <StatusBadge status={wo.status} text={label(workOrderStatus, wo.status)} />
        <WorkOrderTags wo={wo} />
        <PlanProgress wo={wo} />
      </div>
      <div className="stream">
        <dl className="kv">
          <dt>办理</dt>
          <dd><DotLink dotId={wo.dotId} /></dd>
          <dt>来源</dt>
          <dd>
            {workOrderOrigin[wo.origin ?? "user"]}
            {wo.issuerDotId && (
              <>
                {"（"}
                <DotLink dotId={wo.issuerDotId} />
                {"）"}
              </>
            )}
            {wo.trigger && <span className="muted small"> · {workOrderTrigger[wo.trigger]}（平台尽力判断）</span>}
          </dd>
          {wo.basedOnWorkOrderId && (
            <>
              <dt>原单</dt>
              <dd><WorkOrderLink workOrderId={wo.basedOnWorkOrderId} /></dd>
            </>
          )}
          <dt>时间</dt>
          <dd>
            <MetaLine
              parts={[
                <>创建 <Time iso={wo.createdAt} /></>,
                wo.acceptedAt && <>接受 <Time iso={wo.acceptedAt} /></>,
                wo.closedAt && <>结束 <Time iso={wo.closedAt} /></>,
                <>更新 <Time iso={wo.updatedAt} /></>,
              ]}
            />
          </dd>
          {wo.deadline && (
            <>
              <dt>截止</dt>
              <dd><Time iso={wo.deadline} />（到了只提醒一次，不作废）</dd>
            </>
          )}
          {wo.canceledBy && (
            <>
              <dt>取消</dt>
              <dd>{wo.canceledBy === "user" ? "你取消的" : "总 Dot 取消的"}</dd>
            </>
          )}
          {stall && (
            <>
              <dt>停滞</dt>
              <dd>{stall}</dd>
            </>
          )}
        </dl>

        {wo.status === "input_required" && wo.inputRequired && <div className="notice">需要补充：{wo.inputRequired}</div>}
        {wo.blockedReason && wo.status === "working" && <div className="notice">受阻：{wo.blockedReason}</div>}
        {wo.rejectReason && <div className="notice danger">拒绝的理由：{wo.rejectReason}</div>}

        <Section title="描述">
          <div className="msg-text">{wo.description || <span className="muted">（没写）</span>}</div>
        </Section>
        {wo.acceptanceCriteria && (
          <Section title="验收标准">
            <div className="msg-text">{wo.acceptanceCriteria}</div>
          </Section>
        )}
        <Section title="计划">
          {wo.plan.length ? (
            <ol className="small" style={{ margin: 0, paddingLeft: 18 }}>
              {wo.plan.map((s) => {
                const deps = planDependencies(s, wo.plan);
                return (
                  <li key={s.id} style={{ marginBottom: 4 }}>
                    <StatusBadge status={s.status} text={label(planStepStatus, s.status)} /> {s.title}
                    {deps.length > 0 && (
                      <div className="muted">
                        依赖：
                        {deps.map((d, i) => (
                          <span key={d.id}>
                            {i > 0 && "、"}
                            {dependencyLabel(d)}
                            {d.status ? `（${label(planStepStatus, d.status)}）` : "（不在计划里）"}
                          </span>
                        ))}
                      </div>
                    )}
                    {s.agentIds.length > 0 && (
                      <div className="muted">
                        负责：
                        {s.agentIds.map((id, i) => {
                          const a = agentsById.get(id);
                          return (
                            <span key={id}>
                              {i > 0 && "、"}
                              <AgentLink agentId={id} />
                              {a && `（${label(agentStatus, a.status)}）`}
                            </span>
                          );
                        })}
                      </div>
                    )}
                    {s.notes && <div className="muted msg-text">{s.notes}</div>}
                  </li>
                );
              })}
            </ol>
          ) : (
            <Empty>还没有计划</Empty>
          )}
          {wo.progress && <div className="small msg-text"><strong>进度：</strong>{wo.progress}</div>}
        </Section>
        {wo.result && (
          <Section title="结果">
            <div className="msg-text">{wo.result}</div>
          </Section>
        )}
        {wo.decisionsNeeded.length > 0 && (
          <Section title="待决策的问题">
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {wo.decisionsNeeded.map((q, i) => (
                <li key={i} className="msg-text">{q}</li>
              ))}
            </ul>
          </Section>
        )}
        <RefsView refs={wo.refs} />
        <Section title={`原样转交的报告（${wo.forwardedReports.length}）`}>
          {wo.forwardedReports.length ? (
            wo.forwardedReports.map((r, i) => <ForwardedReport key={`${r.agentId}:${r.turnId}`} r={r} index={i + 1} />)
          ) : (
            <Empty>没有附原始报告</Empty>
          )}
        </Section>
        <Section title={`名下的 Agent（${wo.agents.length}）`}>
          {wo.agents.length ? (
            <ul className="list card" style={{ padding: 2 }}>
              {wo.agents.map((a) => (
                <li key={a.id}>
                  <a href={links.agent(a.id)}>
                    <div className="title"><span>{a.title}</span></div>
                    <div className="sub">
                      <StatusBadge status={a.status} text={label(agentStatus, a.status)} />
                      <Time iso={a.updatedAt} />
                    </div>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <Empty>没有 Agent</Empty>
          )}
        </Section>
        <Section title={`信息搜集任务（${wo.infoTasks.length}）`}>
          {wo.infoTasks.length ? <InfoTaskList tasks={wo.infoTasks} /> : <Empty>没有信息搜集任务</Empty>}
        </Section>
        <Section title={`相关的 Dot 消息（${wo.dotMails.length}）`}>
          {wo.dotMails.length ? (
            [...wo.dotMails].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((m) => <DotMailCard key={m.id} mail={m} showWorkOrder={false} />)
          ) : (
            <Empty>没有 Dot 之间的消息</Empty>
          )}
        </Section>
        <CancelBox wo={wo} />
      </div>
    </>
  );
}

export function WorkOrderDetail({ workOrderId }: { workOrderId: string }) {
  const wo = useWorkOrder(workOrderId);
  if (wo.isPending) return <section className="column center"><Loading /></section>;
  if (wo.error) return <section className="column center" style={{ padding: 16 }}><ErrorBox error={wo.error} /></section>;
  return (
    <section className="column center">
      <DetailBody wo={wo.data} />
    </section>
  );
}
