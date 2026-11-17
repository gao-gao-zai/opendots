// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一张任务单（设计稿 dot.html 的 wo-12）：标题和状态，办理、来源、截止；描述、验收标准；
// 受阻、要补充、进度、结果、待决策的问题、引用；计划（一步步，带依赖）；名下的 Agent、信息搜集、Dot 消息。
// "…"里是取消任务单（先确认，红色只在确认框里）。底下是"在任务单页打开"。
import { useState } from "react";
import type { PlanStep } from "@opendots/contracts";
import { commands, useCommand } from "../../../api/commands.ts";
import { qk } from "../../../api/keys.ts";
import { useDots, useWorkOrder } from "../../../api/queries.ts";
import { ConfirmDialog } from "../../../components/Dialog.tsx";
import { DotMailCard, RefsView } from "../../../components/DotMailCard.tsx";
import { DrawerPanel, DrawerSection } from "../../../components/Drawer.tsx";
import { Icon } from "../../../components/icons.tsx";
import { KeyValue, Rows } from "../../../components/Layout.tsx";
import { DotLink, DotName } from "../../../components/links.tsx";
import { Menu } from "../../../components/Menu.tsx";
import { Avatar, StatusDot } from "../../../components/Status.tsx";
import { ErrorBox, Loading } from "../../../components/ui.tsx";
import { label, planStepStatus, workOrderStatus, workOrderTrigger } from "../../../i18n/zh.ts";
import { dependencyLabel, planDependencies } from "../../../lib/plan.ts";
import { links } from "../../../lib/router.ts";
import { WORK_ORDER_DONE } from "../../../lib/status.ts";
import { planProgress, stallText } from "../../work-orders/workOrders.ts";
import { deadlineHint, friendlyTime } from "../time.ts";
import { AgentRow, InfoRow } from "./rows.tsx";
import { numLabel, useWorkOrderIndex } from "./workOrderIndex.ts";

const STEP_CLASS: Record<PlanStep["status"], string> = {
  done: "done",
  skipped: "done",
  in_progress: "running",
  blocked: "wait",
  pending: "todo",
};

function Steps({ plan, agentTitle }: { plan: readonly PlanStep[]; agentTitle: (id: string) => string | null }) {
  return (
    <ol className="cv-steps">
      {plan.map((s) => {
        const deps = planDependencies(s, plan);
        const who = s.agentIds.map((id) => agentTitle(id)).filter((t): t is string => !!t);
        return (
          <li key={s.id} className={`cv-step ${STEP_CLASS[s.status]}`}>
            <span className="cv-step-mark">{(s.status === "done" || s.status === "skipped") && <Icon name="check" size="xs" />}</span>
            <div>
              <div className="cv-step-title">{s.title}</div>
              <div className="cv-step-meta">
                {label(planStepStatus, s.status)}
                {who.map((t) => ` · Agent「${t}」`).join("")}
                {deps.length > 0 && (
                  <>
                    {" · 依赖 "}
                    {deps.map((d, i) => (
                      <span key={d.id}>
                        {i > 0 && "、"}
                        {dependencyLabel(d)}
                        {d.status ? `（${label(planStepStatus, d.status)}）` : "（不在计划里）"}
                      </span>
                    ))}
                  </>
                )}
              </div>
              {s.notes && <div className="cv-step-note">{s.notes}</div>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function WorkOrderPanel({ workOrderId }: { workOrderId: string }) {
  const wo = useWorkOrder(workOrderId);
  const idx = useWorkOrderIndex();
  const dots = useDots();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const cancel = useCommand(() => commands.workOrderCancel(workOrderId, reason.trim()), {
    invalidate: () => [qk.workOrder(workOrderId), qk.workOrders({}), ...(wo.data ? [qk.workOrders({ dotId: wo.data.dotId })] : [])],
  });
  const n = numLabel(idx.numberOf(workOrderId));
  const w = wo.data;
  const terminal = !!w && WORK_ORDER_DONE.includes(w.status);
  const footer = (
    <>
      {w && <span className="muted">更新于 {friendlyTime(w.updatedAt)}</span>}
      <a className="link cv-foot-link" href={links.workOrder(workOrderId)}>
        在任务单页打开
      </a>
    </>
  );
  const tools = (
    <Menu
      label="更多操作"
      items={[
        {
          label: "取消任务单",
          icon: "trash",
          danger: true,
          disabled: !w || terminal,
          title: terminal ? "任务单已经结束" : undefined,
          onSelect: () => {
            cancel.reset();
            setAsking(true);
          },
        },
      ]}
    />
  );
  if (!w) {
    return (
      <DrawerPanel kicker="任务单" title={n || "任务单"} footer={footer}>
        {wo.error ? <ErrorBox error={wo.error} /> : <Loading />}
      </DrawerPanel>
    );
  }
  const dotName = dots.data?.items.find((d) => d.id === w.dotId)?.name;
  const p = planProgress(w.plan);
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  const stall = stallText(w);
  const hint = w.deadline && !terminal ? deadlineHint(w.deadline) : null;
  const agentTitle = (id: string) => w.agents.find((a) => a.id === id)?.title ?? null;
  const liveAgents = [...w.agents].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <DrawerPanel kicker="任务单" title={n || w.title} tools={tools} footer={footer}>
      <DrawerSection>
        <div className="cv-wo-head">
          <h2>{w.title}</h2>
          <StatusDot status={w.status} label={label(workOrderStatus, w.status)} />
        </div>
        <div className="cv-wo-kv">
          <KeyValue
            items={[
              [
                "办理",
                <>
                  {dotName && <Avatar name={dotName} />}
                  <DotLink dotId={w.dotId} />
                </>,
              ],
              [
                "来源",
                <>
                  {w.origin === "dot" ? w.issuerDotId ? <DotName dotId={w.issuerDotId} /> : "总 Dot" : "你"}
                  <span className="muted">· {friendlyTime(w.createdAt)}</span>
                </>,
              ],
              w.origin === "dot" && w.trigger ? ["起因", label(workOrderTrigger, w.trigger)] : null,
              w.deadline
                ? [
                    "截止",
                    <>
                      {friendlyTime(w.deadline)}
                      {hint && <span className="muted">· {hint}</span>}
                    </>,
                  ]
                : null,
              stall ? ["停滞", stall] : null,
              w.basedOnWorkOrderId
                ? [
                    "原单",
                    <a className="link" href={links.workOrder(w.basedOnWorkOrderId)}>
                      {numLabel(idx.numberOf(w.basedOnWorkOrderId)) || "原来那张"} {idx.byId.get(w.basedOnWorkOrderId)?.title ?? ""}
                    </a>,
                  ]
                : null,
            ]}
          />
        </div>
        {w.description && <p className="cv-wo-desc">{w.description}</p>}
        {w.acceptanceCriteria && (
          <div className="cv-wo-block">
            <h4>验收标准</h4>
            <p className="cv-wo-desc">{w.acceptanceCriteria}</p>
          </div>
        )}
        {w.rejectReason && <div className="notice danger cv-wo-note">拒绝的理由：{w.rejectReason}</div>}
        {w.blockedReason && w.status === "working" && <div className="notice cv-wo-note">受阻：{w.blockedReason}</div>}
        {w.inputRequired && w.status === "input_required" && <div className="notice cv-wo-note">需要补充：{w.inputRequired}</div>}
        {w.progress && !terminal && (
          <div className="cv-wo-block">
            <h4>进度</h4>
            <p className="cv-wo-desc">{w.progress}</p>
          </div>
        )}
        {w.result && (
          <div className="cv-wo-block">
            <h4>结果</h4>
            <p className="cv-wo-desc">{w.result}</p>
          </div>
        )}
        {w.decisionsNeeded.length > 0 && (
          <div className="cv-wo-block">
            <h4>待决策</h4>
            <ol className="cv-wo-list">
              {w.decisionsNeeded.map((q, i) => (
                <li key={i}>{q}</li>
              ))}
            </ol>
          </div>
        )}
        <RefsView refs={w.refs} />
        {w.forwardedReports.length > 0 && <p className="cv-hint">附了 {w.forwardedReports.length} 份 Agent 的原始报告，在任务单页看全文</p>}
      </DrawerSection>
      <DrawerSection
        title={
          <>
            计划
            {p.total > 0 && (
              <span className="progress cv-sec-progress">
                <span style={{ width: `${pct}%` }} />
              </span>
            )}
          </>
        }
        more={p.total > 0 ? <span className="num-tab" title="做完和跳过的步数 / 总步数">{p.done} / {p.total} 步</span> : undefined}
      >
        {w.plan.length ? <Steps plan={w.plan} agentTitle={agentTitle} /> : <p className="cv-hint">还没有计划</p>}
      </DrawerSection>
      <DrawerSection
        title="Agent"
        count={liveAgents.length || null}
        more={<a className="link" href={links.agents({ dotId: w.dotId, workOrderId: w.id })}>全部</a>}
      >
        {liveAgents.length ? (
          <Rows>
            {liveAgents.map((a) => (
              <AgentRow key={a.id} a={a} compact />
            ))}
          </Rows>
        ) : (
          <p className="cv-hint">还没有派 Agent</p>
        )}
      </DrawerSection>
      {w.infoTasks.length > 0 && (
        <DrawerSection title="信息搜集" count={w.infoTasks.length}>
          <Rows>
            {w.infoTasks.map((t) => (
              <InfoRow key={t.id} t={t} />
            ))}
          </Rows>
        </DrawerSection>
      )}
      {w.dotMails.length > 0 && (
        <DrawerSection title="Dot 消息" count={w.dotMails.length}>
          <div className="cv-mails">
            {[...w.dotMails]
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
              .map((m) => (
                <DotMailCard key={m.id} mail={m} showWorkOrder={false} />
              ))}
          </div>
        </DrawerSection>
      )}
      <ConfirmDialog
        open={asking}
        title={`取消任务单${n ? ` ${n}` : ""}？`}
        confirmLabel="取消任务单"
        cancelLabel="先不取消"
        pending={cancel.isPending}
        error={cancel.error}
        onConfirm={() =>
          cancel.mutate(undefined, {
            onSuccess: () => {
              setAsking(false);
              setReason("");
            },
          })
        }
        onCancel={() => setAsking(false)}
      >
        <p>「{w.title}」取消后，名下的 Agent 收尾后归档，挂着的信息搜集任务会停下。这一步不能撤回。</p>
        <label className="field cv-dialog-field">
          <span>理由（可选，会告诉办理的 Dot{w.issuerDotId ? "和下单的总 Dot" : ""}）</span>
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
      </ConfirmDialog>
    </DrawerPanel>
  );
}
