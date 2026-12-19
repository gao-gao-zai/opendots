// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单详情页（m2-spec 8.2，#/work-orders/<id>）：和 Agent 页一样是 760 宽的一栏，顶栏是"任务单 / #12 标题"和状态，
// "取消任务单"（写理由）在顶栏的"…"菜单里，点了先弹确认框。
// 内容：概况（办理、来源、截止、时间、原单、停滞）、描述、验收标准、计划（每步的依赖和负责的 Agent）、结果、待决策问题、引用、
// 原样转交的报告（展开看全文）、名下的 Agent、花费和预算（m5-spec 6.7，可以设预算）、信息搜集任务、相关的 Dot 消息。
import { useState } from "react";
import { ManagedPanel } from "./ManagedPanel.tsx";
import { WorkOrderWorkflows } from "./WorkflowPanel.tsx";
import type { ForwardedReportRef, WorkOrderDetail as Detail } from "@opendots/contracts";
import { useTurnReport, useWorkOrder } from "../../api/queries.ts";
import { DotMailCard, RefsView } from "../../components/DotMailCard.tsx";
import { ConversationLayout, Row, Rows, Section, TopbarTitle } from "../../components/Layout.tsx";
import { AgentLink } from "../../components/links.tsx";
import { Menu } from "../../components/Menu.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import type { WorkOrderFilter } from "../../lib/router.ts";
import { label, reportStatus, workOrderStatus, workOrderTrigger } from "../../i18n/zh.ts";
import { WORK_ORDER_DONE } from "../../lib/status.ts";
import { AgentStatusDot } from "../agents/AgentBits.tsx";
import { InfoTaskList } from "../info/InfoBits.tsx";
import { CancelWorkOrderDialog, cancelMenuItem } from "./CancelWorkOrder.tsx";
import { DayTime, DeadlineText, DotChip, PlanBar, PlanSteps, SumCell, WorkOrderRefLink, useWorkOrderNumbers } from "./WorkOrderBits.tsx";
import { planProgress, stallText } from "./workOrders.ts";
import { WO_BUDGET_SCOPE, woBudgetCell, woBudgetState } from "./budget.ts";
import { WorkOrderSpendSection } from "./WorkOrderBudget.tsx";

/** 原样转交的一份报告：展开时才拉全文（GET /agents/:id/turns/:turnId/report）。 */
function ForwardedReport({ r, index }: { r: ForwardedReportRef; index: number }) {
  const [open, setOpen] = useState(false);
  const report = useTurnReport(r.agentId, r.turnId, open);
  const rep = report.data?.report ?? null;
  return (
    <details className="fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        第 {index} 份 · 来自 <AgentLink agentId={r.agentId} />
        {rep && <span> · {label(reportStatus, rep.status)}</span>}
      </summary>
      <div className="fold-body">
        {open && report.isPending && <Loading />}
        <ErrorBox error={report.error} />
        {rep && (
          <div className="wo-report">
            <div className="msg-text">{rep.summary}</div>
            {rep.changes && <div className="msg-text"><strong>改动：</strong>{rep.changes}</div>}
            {rep.openIssues && <div className="msg-text"><strong>遗留问题：</strong>{rep.openIssues}</div>}
            {rep.decisionsNeeded && <div className="msg-text"><strong>待决策：</strong>{rep.decisionsNeeded}</div>}
          </div>
        )}
        {report.data?.fullText && (
          <details className="fold">
            <summary>汇报全文</summary>
            <div className="fold-body msg-text">{report.data.fullText}</div>
          </details>
        )}
        {report.data && !rep && !report.data.fullText && <span className="muted">这一轮没有汇报</span>}
        <div className="wo-report-link">
          <a href={links.agent(r.agentId)}>到 Agent 的时间线看这一轮</a>
        </div>
      </div>
    </details>
  );
}

function Summary({ wo }: { wo: Detail }) {
  const stall = stallText(wo);
  const origin = wo.origin ?? "user";
  return (
    <dl className="card aw-sum">
      <SumCell k="办理">
        <DotChip dotId={wo.dotId} />
      </SumCell>
      <SumCell k="来源" title={wo.trigger ? `${workOrderTrigger[wo.trigger]}（平台尽力判断）` : undefined}>
        {wo.issuerDotId ? <DotChip dotId={wo.issuerDotId} /> : origin === "user" ? "你" : "总 Dot"}
        {wo.trigger && <span className="muted">· {workOrderTrigger[wo.trigger]}</span>}
      </SumCell>
      <SumCell k="计划">
        <PlanBar wo={wo} />
      </SumCell>
      {wo.deadline && (
        <SumCell k="截止" title="到了只提醒一次，不作废">
          <DeadlineText wo={wo} />
        </SumCell>
      )}
      <SumCell k="创建">
        <DayTime iso={wo.createdAt} />
      </SumCell>
      {wo.acceptedAt && (
        <SumCell k="接受">
          <DayTime iso={wo.acceptedAt} />
        </SumCell>
      )}
      {wo.closedAt && (
        <SumCell k="结束">
          <DayTime iso={wo.closedAt} />
        </SumCell>
      )}
      <SumCell k="更新">
        <DayTime iso={wo.updatedAt} />
      </SumCell>
      {wo.basedOnWorkOrderId && (
        <SumCell k="原单">
          <WorkOrderRefLink id={wo.basedOnWorkOrderId} fallback="原来的任务单" />
        </SumCell>
      )}
      {(wo.budget?.costUsd ?? null) !== null && (
        <SumCell k={wo.cost ? "已花 / 预算" : "预算"} title={woBudgetState(wo)?.detail ?? WO_BUDGET_SCOPE}>
          <span className="num-tab">{woBudgetCell(wo)}</span>
          {woBudgetState(wo) && <span className="muted">· {woBudgetState(wo)!.text}</span>}
        </SumCell>
      )}
      {wo.canceledBy && <SumCell k="取消">{wo.canceledBy === "user" ? "你取消的" : "总 Dot 取消的"}</SumCell>}
      {stall && (
        <SumCell k="停滞" title={stall}>
          {stall}
        </SumCell>
      )}
    </dl>
  );
}

function DetailBody({ wo }: { wo: Detail }) {
  const p = planProgress(wo.plan);
  const agents = [...wo.agents].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const r = wo.refs as Partial<Detail["refs"]> | null | undefined;
  const hasRefs = [r?.branches, r?.commits, r?.paths, r?.agentIds].some((x) => (x?.length ?? 0) > 0);
  // 没有内容的几块不单列，合成最后一行说明
  const none = [
    wo.forwardedReports.length === 0 && "原样转交的报告",
    wo.infoTasks.length === 0 && "信息搜集任务",
    wo.dotMails.length === 0 && "Dot 之间的消息",
  ].filter((x): x is string => !!x);
  return (
    <div className="wo-detail">
      {wo.managed ? <ManagedPanel key={wo.managed.revision} wo={wo} m={wo.managed} /> : <p className="muted">受管范围与逐项验收 · 旧版未记录</p>}
      <Summary wo={wo} />
      {!wo.managed && <WorkOrderWorkflows workOrder={wo} />}
      {wo.status === "input_required" && wo.inputRequired && <div className="notice">需要补充：{wo.inputRequired}</div>}
      {wo.blockedReason && wo.status === "working" && <div className="notice">受阻：{wo.blockedReason}</div>}
      {wo.rejectReason && <div className="notice danger">拒绝的理由：{wo.rejectReason}</div>}

      <Section title="描述">
        <div className="wo-prose msg-text">{wo.description || <span className="muted">（没写）</span>}</div>
      </Section>
      {!wo.managed && wo.acceptanceCriteria && (
        <Section title="验收标准">
          <div className="wo-prose msg-text">{wo.acceptanceCriteria}</div>
        </Section>
      )}
      <Section title="计划" actions={p.total > 0 && <span className="wo-plan-n num-tab">{p.done} / {p.total} 步</span>}>
        {p.total > 0 ? (
          <>
            <div className="progress wo-plan-bar" title="做完和跳过的步数 / 总步数">
              <span style={{ width: `${Math.round((p.done / p.total) * 100)}%` }} />
            </div>
            <PlanSteps wo={wo} agents={wo.agents} full />
          </>
        ) : (
          <p className="wo-none">还没有计划</p>
        )}
        {/* 进度是做的过程中写的，单子结束后就过时了（结果在下面） */}
        {wo.progress && !WORK_ORDER_DONE.includes(wo.status) && (
          <p className="wo-progress msg-text">
            <span className="muted">进度：</span>
            {wo.progress}
          </p>
        )}
      </Section>
      {wo.result && (
        <Section title="结果">
          <div className="wo-prose msg-text">{wo.result}</div>
        </Section>
      )}
      {wo.decisionsNeeded.length > 0 && (
        <Section title="待决策的问题">
          <ul className="wo-list">
            {wo.decisionsNeeded.map((q, i) => (
              <li key={i} className="msg-text">
                {q}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {hasRefs && (
        <Section title="引用">
          <RefsView refs={wo.refs} />
        </Section>
      )}
      <Section title="名下的 Agent" count={agents.length}>
        {agents.length ? (
          <Rows>
            {agents.map((a) => (
              <Row
                key={a.id}
                href={links.agent(a.id)}
                icon="bot"
                title={a.title}
                time={<DayTime iso={a.updatedAt} />}
                status={<AgentStatusDot a={a} />}
                chevron
              />
            ))}
          </Rows>
        ) : (
          <p className="wo-none">还没有派 Agent</p>
        )}
      </Section>
      <WorkOrderSpendSection wo={wo} />
      {wo.forwardedReports.length > 0 && (
        <Section title={`原样转交的报告（${wo.forwardedReports.length}）`}>
          {wo.forwardedReports.map((r, i) => (
            <ForwardedReport key={`${r.agentId}:${r.turnId}`} r={r} index={i + 1} />
          ))}
        </Section>
      )}
      {wo.infoTasks.length > 0 && (
        <Section title="信息搜集任务" count={wo.infoTasks.length}>
          <InfoTaskList tasks={wo.infoTasks} />
        </Section>
      )}
      {wo.dotMails.length > 0 && (
        <Section title="相关的 Dot 消息" count={wo.dotMails.length}>
          <div className="stack">
            {[...wo.dotMails]
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
              .map((m) => (
                <DotMailCard key={m.id} mail={m} showWorkOrder={false} />
              ))}
          </div>
        </Section>
      )}
      {none.length > 0 && <p className="wo-none wo-none-foot">没有{none.join("、")}。</p>}
    </div>
  );
}

export function WorkOrderDetail({ workOrderId, filter }: { workOrderId: string; filter?: WorkOrderFilter }) {
  const q = useWorkOrder(workOrderId);
  const num = useWorkOrderNumbers().get(workOrderId);
  const [canceling, setCanceling] = useState(false);
  const wo = q.data;
  return (
    <ConversationLayout
      variant="page"
      title={
        <TopbarTitle
          crumb={{ href: links.workOrders(filter), label: "任务单" }}
          status={wo && <StatusDot status={wo.status} label={label(workOrderStatus, wo.status)} />}
        >
          {num !== undefined && <span className="wo-topnum">#{num}</span>}
          {wo?.title ?? ""}
        </TopbarTitle>
      }
      actions={wo && <Menu label="更多操作" items={[cancelMenuItem(wo, () => setCanceling(true))]} />}
    >
      {q.isPending ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : wo && <DetailBody wo={wo} />}
      {wo && <CancelWorkOrderDialog wo={wo} num={num} open={canceling} onClose={() => setCanceling(false)} />}
    </ConversationLayout>
  );
}
