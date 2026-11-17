// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一张任务单（样稿 dot-drawer.html 的任务单面板）：标题和状态、办理 / 来源 / 截止、描述、计划、名下的 Agent。
// "取消任务单"在顶上 × 旁边的"…"菜单里；底部只有"在任务单页打开"。任务单列表、Dot 页都能用：
//   <Drawer …><WorkOrderPanel workOrderId={id} onOpenAgent={(id) => d.push({ kind: "agent", id })} /></Drawer>
import { useState } from "react";
import type { WorkOrderDetail } from "@opendots/contracts";
import { useWorkOrder } from "../../api/queries.ts";
import { DrawerPanel, DrawerSection } from "../../components/Drawer.tsx";
import { KeyValue, Row, Rows } from "../../components/Layout.tsx";
import { Menu } from "../../components/Menu.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { agentStatus, label, workOrderStatus } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { CancelWorkOrderDialog, cancelMenuItem } from "./CancelWorkOrder.tsx";
import { DayTime, DeadlineText, DotChip, PlanSteps, useWorkOrderNumbers } from "./WorkOrderBits.tsx";
import { planProgress, stallText } from "./workOrders.ts";

/** 来源：你 / 下单的总 Dot，后面是开单时间。 */
export function OriginValue({ wo }: { wo: WorkOrderDetail }) {
  return (
    <>
      {wo.issuerDotId ? <DotChip dotId={wo.issuerDotId} /> : (wo.origin ?? "user") === "user" ? "你" : "总 Dot"}
      <span className="muted">
        · <DayTime iso={wo.createdAt} />
      </span>
    </>
  );
}

function PanelBody({ wo, onOpenAgent }: { wo: WorkOrderDetail; onOpenAgent?: (agentId: string) => void }) {
  const p = planProgress(wo.plan);
  const stall = stallText(wo);
  const agents = [...wo.agents].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <>
      <section className="drawer-sec">
        <div className="wo-head">
          <h2>{wo.title}</h2>
          <StatusDot status={wo.status} label={label(workOrderStatus, wo.status)} />
        </div>
        <div className="wo-head-kv">
          <KeyValue
            items={[
              ["办理", <DotChip key="d" dotId={wo.dotId} />],
              ["来源", <OriginValue key="o" wo={wo} />],
              !!wo.deadline && ["截止", <DeadlineText key="dl" wo={wo} />],
              !!stall && ["停滞", stall],
            ]}
          />
        </div>
        {wo.status === "input_required" && wo.inputRequired && <div className="notice wo-gap">需要补充：{wo.inputRequired}</div>}
        {wo.blockedReason && wo.status === "working" && <div className="notice wo-gap">受阻：{wo.blockedReason}</div>}
        {wo.rejectReason && <div className="notice danger wo-gap">拒绝的理由：{wo.rejectReason}</div>}
        {wo.description && <p className="wo-desc msg-text">{wo.description}</p>}
      </section>
      {p.total > 0 && (
        <section className="drawer-sec">
          <h3 className="sec-title wo-plan-title" title="做完和跳过的步数 / 总步数">
            计划
            <span className="progress">
              <span style={{ width: `${Math.round((p.done / p.total) * 100)}%` }} />
            </span>
            <span className="n num-tab">
              {p.done} / {p.total} 步
            </span>
          </h3>
          <PlanSteps wo={wo} agents={wo.agents} onOpenAgent={onOpenAgent} />
        </section>
      )}
      {wo.result && (
        <DrawerSection title="结果">
          <p className="wo-desc msg-text">{wo.result}</p>
        </DrawerSection>
      )}
      <DrawerSection title="Agent" count={agents.length}>
        {agents.length ? (
          <Rows>
            {agents.map((a) => (
              <Row
                key={a.id}
                compact
                icon="bot"
                title={a.title}
                time={<DayTime iso={a.updatedAt} />}
                status={<StatusDot status={a.status} label={label(agentStatus, a.status)} />}
                chevron
                {...(onOpenAgent ? { onClick: () => onOpenAgent(a.id) } : { href: links.agent(a.id) })}
              />
            ))}
          </Rows>
        ) : (
          <p className="wo-none">还没有派 Agent</p>
        )}
      </DrawerSection>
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
