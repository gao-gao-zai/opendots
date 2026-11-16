// SPDX-License-Identifier: GPL-3.0-or-later
// 右边栏：这个 Dot 的任务单和计划（可以取消）、Agent 状态、合并记录（m1-spec 8）。
// 里程碑 2（m2-spec 8.2）：任务单标出来源（你 / 总 Dot）、待接受、停滞计数和截止时间；另加"Dot 消息"、
// "未挂任务单的 Agent"和信息搜集任务。总 Dot 的右栏另见 ChiefSidePanel.tsx。
import type { Agent, Merge, PlanStep, WorkOrder } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useAgents, useDotMails, useInfoTasks, useMerges, useWorkOrders } from "../../api/queries.ts";
import { DotMailCard } from "../../components/DotMailCard.tsx";
import { ConfirmButton, Empty, ErrorBox, StatusBadge, Time } from "../../components/ui.tsx";
import { dependencyLabel, planDependencies } from "../../lib/plan.ts";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE, isUntrackedAgent } from "../../lib/status.ts";
import { agentStatus, label, mergeStatus, planStepStatus, preset, queuedReason, workOrderStatus } from "../../i18n/zh.ts";
import { InfoTaskList } from "../info/InfoBits.tsx";
import { PlanProgress, WorkOrderTags } from "../work-orders/WorkOrderBits.tsx";

function isTerminal(w: WorkOrder): boolean {
  return WORK_ORDER_DONE.includes(w.status);
}

/** 这一步依赖哪几步：写出第几步、标题和它们现在的状态。 */
function StepDependencies({ step, plan }: { step: PlanStep; plan: readonly PlanStep[] }) {
  const deps = planDependencies(step, plan);
  if (deps.length === 0) return null;
  return (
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
  );
}

export function WorkOrderCard({ wo, agents }: { wo: WorkOrder; agents: Agent[] }) {
  const cancel = useCommand(() => commands.workOrderCancel(wo.id), { invalidate: () => [qk.workOrders({ dotId: wo.dotId })] });
  const mine = agents.filter((a) => a.workOrderId === wo.id);
  return (
    <div className="card">
      <div className="card-head">
        <StatusBadge status={wo.status} text={label(workOrderStatus, wo.status)} />
        <strong style={{ flex: 1, minWidth: 0 }}>
          <a href={links.workOrder(wo.id)}>{wo.title}</a>
        </strong>
      </div>
      <div className="card-body">
        <div className="actions-row small">
          <WorkOrderTags wo={wo} />
          <PlanProgress wo={wo} />
        </div>
        {wo.blockedReason && wo.status === "working" && <div className="notice">受阻：{wo.blockedReason}</div>}
        {wo.inputRequired && wo.status === "input_required" && <div className="notice">需要补充：{wo.inputRequired}</div>}
        {wo.progress && <div className="small msg-text">{wo.progress}</div>}
        {wo.result && <div className="small msg-text"><strong>结果：</strong>{wo.result}</div>}
        {wo.plan.length > 0 && (
          <ol className="small" style={{ margin: 0, paddingLeft: 18 }}>
            {wo.plan.map((s) => (
              <li key={s.id} style={{ marginBottom: 3 }}>
                <StatusBadge status={s.status} text={label(planStepStatus, s.status)} /> {s.title}
                <StepDependencies step={s} plan={wo.plan} />
                {s.notes && <div className="muted">{s.notes}</div>}
              </li>
            ))}
          </ol>
        )}
        <div className="actions-row small">
          <a href={links.agents({ dotId: wo.dotId, workOrderId: wo.id })}>{mine.length} 个 Agent</a>
          <span className="muted">
            更新于 <Time iso={wo.updatedAt} />
          </span>
          <span className="spacer" />
          {!isTerminal(wo) && (
            <ConfirmButton className="small" confirmText="确认取消" disabled={cancel.isPending} onConfirm={() => cancel.mutate()}>
              取消任务单
            </ConfirmButton>
          )}
        </div>
        <ErrorBox error={cancel.error} />
      </div>
    </div>
  );
}

function AgentRow({ a }: { a: Agent }) {
  return (
    <li>
      <a href={links.agent(a.id)}>
        <div className="title">
          <span>{a.title}</span>
        </div>
        <div className="sub">
          <StatusBadge status={a.status} text={label(agentStatus, a.status)} />
          <span>{label(preset, a.preset)}</span>
          {a.network && <span className="tag danger">联网</span>}
          {a.status === "queued" && a.queuedReason && <span>{label(queuedReason, a.queuedReason)}</span>}
        </div>
      </a>
    </li>
  );
}

function MergeRow({ m }: { m: Merge }) {
  return (
    <li style={{ padding: "6px 8px" }}>
      <div className="title">
        <code>{m.sourceBranch}</code>
        <span className="muted">→</span>
        <code>{m.targetBranch}</code>
      </div>
      <div className="sub">
        <StatusBadge status={m.status} text={label(mergeStatus, m.status)} />
        {m.conflictFiles.length > 0 && <span>{m.conflictFiles.length} 个文件冲突</span>}
        <Time iso={m.updatedAt} />
      </div>
      {m.message && <div className="small muted msg-text">{m.message}</div>}
    </li>
  );
}

const ACTIVE_FIRST = (a: { status: string; updatedAt: string }, b: { status: string; updatedAt: string }, done: (s: string) => boolean) =>
  Number(done(a.status)) - Number(done(b.status)) || b.updatedAt.localeCompare(a.updatedAt);

function AgentList({ agents }: { agents: Agent[] }) {
  return (
    <ul className="list card" style={{ padding: 2 }}>
      {agents.map((a) => (
        <AgentRow key={a.id} a={a} />
      ))}
    </ul>
  );
}

export function DotSidePanel({ dotId }: { dotId: string }) {
  const wos = useWorkOrders({ dotId });
  const agents = useAgents({ dotId });
  const merges = useMerges();
  const mails = useDotMails({ dotId });
  const infos = useInfoTasks({ dotId });
  const agentList = agents.data?.items ?? [];
  const sortedWos = [...(wos.data?.items ?? [])].sort((a, b) =>
    ACTIVE_FIRST(a, b, (s) => (WORK_ORDER_DONE as readonly string[]).includes(s)),
  );
  const liveAgents = agentList.filter((a) => a.status !== "archived");
  const archived = agentList.length - liveAgents.length;
  const sortedAgents = [...liveAgents].sort((a, b) => ACTIVE_FIRST(a, b, (s) => s === "stopped"));
  // 交接过来、还没挂任务单的单列（m2-spec 2.3，isUntrackedAgent）：登记前状态板也单列它们。Dot 自己没挂单派的留在上面。
  const untracked = sortedAgents.filter(isUntrackedAgent);
  const tracked = sortedAgents.filter((a) => !isUntrackedAgent(a));
  const mailList = [...(mails.data?.items ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
  const infoList = [...(infos.data?.items ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
  const myMerges = (merges.data?.items ?? []).filter((m) => m.dotId === dotId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <>
      <h3>任务单</h3>
      <ErrorBox error={wos.error} />
      {sortedWos.length ? sortedWos.map((w) => <WorkOrderCard key={w.id} wo={w} agents={agentList} />) : <Empty>还没有任务单</Empty>}
      <h3>
        Agent <a className="small" href={links.agents({ dotId })} style={{ fontWeight: 400 }}>全部</a>
      </h3>
      <ErrorBox error={agents.error} />
      {/* 只有未挂任务单的 Agent 时，不能写"没有在用的 Agent"。 */}
      {tracked.length ? <AgentList agents={tracked} /> : <Empty>{untracked.length ? "没有挂在任务单上的 Agent" : "没有在用的 Agent"}</Empty>}
      {archived > 0 && <div className="muted small" style={{ marginTop: 4 }}>另有 {archived} 个已归档</div>}
      {untracked.length > 0 && (
        <>
          <h3 title="你交给它接管、还没登记进任务单的 Agent">未挂任务单的 Agent</h3>
          <AgentList agents={untracked} />
        </>
      )}
      <h3>
        Dot 消息 <a className="small" href={links.workOrders({ dotId })} style={{ fontWeight: 400 }}>任务单看板</a>
      </h3>
      <ErrorBox error={mails.error} />
      {mailList.length ? mailList.map((m) => <DotMailCard key={m.id} mail={m} />) : <Empty>没有 Dot 之间的消息</Empty>}
      <h3>
        信息搜集 <a className="small" href={links.infoTasks({ dotId })} style={{ fontWeight: 400 }}>全部</a>
      </h3>
      <ErrorBox error={infos.error} />
      {infoList.length ? <InfoTaskList tasks={infoList} /> : <Empty>没有信息搜集任务</Empty>}
      <h3>合并记录</h3>
      <ErrorBox error={merges.error} />
      {myMerges.length ? (
        <ul className="list card" style={{ padding: 2 }}>
          {myMerges.map((m) => (
            <MergeRow key={m.id} m={m} />
          ))}
        </ul>
      ) : (
        <Empty>还没有合并</Empty>
      )}
    </>
  );
}
