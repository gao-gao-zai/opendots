// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一张任务单（样稿 dot-drawer.html 的任务单面板）：标题和状态、办理 / 来源 / 截止、描述、计划、名下的 Agent。
// 另外有就写：原单、停滞、受阻、要补充、拒绝的理由、进度、待决策、结果、信息搜集；预算一直有（m5-spec 6.7，可以设）；验收标准、引用、Dot 消息、转交的报告在任务单页看。
// "取消任务单"在顶上 × 旁边的"…"菜单里；底部只有"在任务单页打开"。任务单列表、Agent 页、Dot 页的抽屉都用这一个：
//   <Drawer …><WorkOrderPanel workOrderId={id} onOpenAgent={(id) => d.push({ kind: "agent", id })} /></Drawer>
import { Suspense, useState } from "react";
import { lazyView } from "../../components/lazyView.tsx";
import type { WorkOrderDetail } from "@opendots/contracts";
import { useWorkOrder } from "../../api/queries.ts";
import { DrawerPanel, DrawerSection } from "../../components/Drawer.tsx";
import { KeyValue, Row, Rows } from "../../components/Layout.tsx";
import { Menu } from "../../components/Menu.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { label, workOrderStatus, workOrderTrigger } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE } from "../../lib/status.ts";
import { AgentStatusDot } from "../agents/AgentBits.tsx";
import { InfoTaskList } from "../info/InfoBits.tsx";
import { CancelWorkOrderDialog, cancelMenuItem } from "./CancelWorkOrder.tsx";
import { DayTime, DeadlineText, DotChip, PlanSteps, WorkOrderRefLink, useWorkOrderNumbers } from "./WorkOrderBits.tsx";
import { planProgress, stallText } from "./workOrders.ts";
import { WorkOrderBudgetPanel } from "./WorkOrderBudget.tsx";

// Dot 页也能直接打开任务抽屉。只延迟任务专用操作，标题、关闭键和详情查询照常挂载。
const ManagedPanel = lazyView(() => import("./ManagedPanel.tsx").then(m => m.ManagedPanel));
const WorkOrderWorkflows = lazyView(() => import("./WorkflowPanel.tsx").then(m => m.WorkOrderWorkflows));

/** 来源：你 / 下单的总 Dot，后面是开单时间；总 Dot 下的单悬停看起因。 */
export function OriginValue({ wo }: { wo: WorkOrderDetail }) {
  return (
    <span title={wo.trigger ? `${workOrderTrigger[wo.trigger]}（平台尽力判断）` : undefined}>
      {wo.issuerDotId ? <DotChip dotId={wo.issuerDotId} /> : (wo.origin ?? "user") === "user" ? "你" : "总 Dot"}
      <span className="muted">
        {" "}
        · <DayTime iso={wo.createdAt} />
      </span>
    </span>
  );
}

function PanelBody({ wo, onOpenAgent }: { wo: WorkOrderDetail; onOpenAgent?: (agentId: string) => void }) {
  const p = planProgress(wo.plan);
  const stall = stallText(wo);
  const terminal = WORK_ORDER_DONE.includes(wo.status);
  const agents = [...wo.agents].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // 抽屉里放不下的几块，只说一句在任务单页看
  const elsewhere = [
    wo.dotMails.length > 0 && `${wo.dotMails.length} 条 Dot 消息`,
    wo.forwardedReports.length > 0 && `${wo.forwardedReports.length} 份转交的报告`,
  ].filter((x): x is string => !!x);
  return (
    <>
      <section className="drawer-sec">
        <div className="wo-head">
          <h2>{wo.title}</h2>
          <StatusDot status={wo.status} label={label(workOrderStatus, wo.status)} />
        </div>
        {wo.managed && <Suspense fallback={<Loading />}>
          <ManagedPanel key={wo.managed.revision} wo={wo} m={wo.managed} compact />
        </Suspense>}
        <div className="wo-head-kv">
          <KeyValue
            items={[
              ["办理", <DotChip key="d" dotId={wo.dotId} />],
              ["来源", <OriginValue key="o" wo={wo} />],
              !!wo.deadline && ["截止", <DeadlineText key="dl" wo={wo} />],
              !!stall && ["停滞", stall],
              !!wo.basedOnWorkOrderId && ["原单", <WorkOrderRefLink key="b" id={wo.basedOnWorkOrderId} fallback="原来的任务单" />],
            ]}
          />
        </div>
        {wo.status === "input_required" && wo.inputRequired && <div className="notice wo-gap">需要补充：{wo.inputRequired}</div>}
        {wo.blockedReason && wo.status === "working" && <div className="notice wo-gap">受阻：{wo.blockedReason}</div>}
        {wo.rejectReason && <div className="notice danger wo-gap">拒绝的理由：{wo.rejectReason}</div>}
        {wo.description && <p className="wo-desc msg-text">{wo.description}</p>}
      </section>
      <section className="drawer-sec">
        <h3 className="sec-title wo-plan-title" title={p.total > 0 ? "做完和跳过的步数 / 总步数" : undefined}>
          计划
          {p.total > 0 && (
            <>
              <span className="progress">
                <span style={{ width: `${Math.round((p.done / p.total) * 100)}%` }} />
              </span>
              <span className="n num-tab">
                {p.done} / {p.total} 步
              </span>
            </>
          )}
        </h3>
        {p.total > 0 ? <PlanSteps wo={wo} agents={wo.agents} onOpenAgent={onOpenAgent} /> : <p className="wo-none">还没有计划</p>}
        {wo.progress && !terminal && <p className="wo-progress msg-text">进度：{wo.progress}</p>}
      </section>
      {wo.decisionsNeeded.length > 0 && (
        <DrawerSection title="待决策" count={wo.decisionsNeeded.length}>
          <ol className="wo-list wo-list-sm">
            {wo.decisionsNeeded.map((q, i) => (
              <li key={i} className="msg-text">
                {q}
              </li>
            ))}
          </ol>
        </DrawerSection>
      )}
      {wo.result && (
        <DrawerSection title="结果">
          <p className="wo-desc msg-text">{wo.result}</p>
        </DrawerSection>
      )}
      <DrawerSection
        title="Agent"
        count={agents.length}
        more={agents.length > 0 && <a className="link" href={links.agents({ dotId: wo.dotId, workOrderId: wo.id })}>全部</a>}
      >
        {agents.length ? (
          <Rows>
            {agents.map((a) => (
              <Row
                key={a.id}
                compact
                icon="bot"
                title={a.title}
                titleAttr={a.title}
                time={<DayTime iso={a.updatedAt} />}
                status={<AgentStatusDot a={a} />}
                chevron
                {...(onOpenAgent ? { onClick: () => onOpenAgent(a.id) } : { href: links.agent(a.id) })}
              />
            ))}
          </Rows>
        ) : (
          <p className="wo-none">还没有派 Agent</p>
        )}
      </DrawerSection>
      <WorkOrderBudgetPanel wo={wo} />
      {!wo.managed && <Suspense fallback={<Loading />}>
        <WorkOrderWorkflows workOrder={wo} compact />
      </Suspense>}
      {wo.infoTasks.length > 0 && (
        <DrawerSection title="信息搜集" count={wo.infoTasks.length}>
          <InfoTaskList tasks={wo.infoTasks} />
        </DrawerSection>
      )}
      {elsewhere.length > 0 && <p className="wo-none wo-elsewhere">另有{elsewhere.join("、")}，在任务单页看</p>}
    </>
  );
}

export function WorkOrderPanel({ workOrderId, onOpenAgent }: { workOrderId: string; onOpenAgent?: (agentId: string) => void }) {
  const q = useWorkOrder(workOrderId);
  const num = useWorkOrderNumbers().get(workOrderId);
  const [canceling, setCanceling] = useState(false);
  const wo = q.data;
  return (
    <DrawerPanel
      kicker="任务单"
      title={num !== undefined ? `#${num}` : wo?.title}
      tools={wo && <Menu label="更多操作" items={[cancelMenuItem(wo, () => setCanceling(true))]} />}
      footer={<a className="link" href={links.workOrder(workOrderId)}>在任务单页打开</a>}
    >
      {q.isPending ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : wo && <PanelBody wo={wo} onOpenAgent={onOpenAgent} />}
      {wo && <CancelWorkOrderDialog wo={wo} num={num} open={canceling} onClose={() => setCanceling(false)} />}
    </DrawerPanel>
  );
}
