// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 页（m1-spec 8）：#/agents 是 960 宽的列表页（和任务单列表一个样子：22px 标题、筛选、表格），
// 点一行进 #/agents/<id> 的 Agent 详情（760 宽一栏，顶栏"Agent / 标题"）；#/agents/new 是新建 Agent 的表单。
// 里程碑 2（m2-spec 6.1、8.2）：没有 Dot 的 Agent 写"你"（你直接管）；有"没有 Dot 的""未挂任务单的"筛选和"新建 Agent"。
import type { Agent } from "@opendots/contracts";
import { useAgents, useDots, useWorkOrderIndexRows, useWorkOrders } from "../../api/queries.ts";
import { ButtonLink } from "../../components/Button.tsx";
import { EmptyState, ListLayout } from "../../components/Layout.tsx";
import { Avatar, Tag } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { AGENT_STATUSES, isUntrackedAgent } from "../../lib/status.ts";
import { hrefFor, links, navigate } from "../../lib/router.ts";
import type { AgentFilter, Route } from "../../lib/router.ts";
import { agentStatus, label, preset } from "../../i18n/zh.ts";
import { DayTime, useWorkOrderNumbers } from "../work-orders/WorkOrderBits.tsx";
import { AgentStatusDot, MachineTag } from "./AgentBits.tsx";
import { AgentDetail } from "./AgentDetail.tsx";
import { AgentForm } from "./AgentForm.tsx";
import { hostPresetLabel } from "./agentForm.ts";
import { hostEnvironmentLabel } from "./hostEnvironment.ts";

/** 归属筛选：全部、没有 Dot 的（你直接建的）、有 Dot 但没挂任务单的。 */
type OwnerChoice = "" | "none" | "untracked";

function ownerChoice(f: AgentFilter): OwnerChoice {
  return f.owner === "none" ? "none" : f.untracked === "1" ? "untracked" : "";
}

function withOwner(f: AgentFilter, c: OwnerChoice): AgentFilter {
  const { owner: _o, untracked: _u, ...rest } = f;
  if (c === "none") return { ...rest, owner: "none", dotId: undefined, workOrderId: undefined };
  if (c === "untracked") return { ...rest, untracked: "1", workOrderId: undefined };
  return rest;
}

function Filters({ filter }: { filter: AgentFilter }) {
  const dots = useDots();
  const index = useWorkOrderIndexRows();
  const byDot = useWorkOrders({ dotId: filter.dotId }, !!filter.dotId);
  const wos = filter.dotId ? byDot : index;
  const nums = useWorkOrderNumbers();
  const go = (next: AgentFilter) => navigate(hrefFor({ page: "agents", agentId: null, filter: next }));
  const owner = ownerChoice(filter);
  return (
    <>
      <select className="filter" aria-label="按归属筛选" value={owner} onChange={(e) => go(withOwner(filter, e.target.value as OwnerChoice))}>
        <option value="">全部归属</option>
        <option value="none">没有 Dot 的（你直接管）</option>
        <option value="untracked">交接过来、未挂任务单的</option>
      </select>
      <select
        className="filter"
        aria-label="按 Dot 筛选"
        disabled={owner === "none"}
        value={filter.dotId ?? ""}
        onChange={(e) => go({ ...filter, dotId: e.target.value || undefined, workOrderId: undefined })}
      >
        <option value="">全部 Dot</option>
        {dots.data?.items.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <select
        className="filter ag-filter-wo"
        aria-label="按任务单筛选"
        disabled={owner !== ""}
        value={filter.workOrderId ?? ""}
        onChange={(e) => go({ ...filter, workOrderId: e.target.value || undefined })}
      >
        <option value="">全部任务单</option>
        {wos.data?.items.map((w) => (
          <option key={w.id} value={w.id}>
            {nums.has(w.id) ? `#${nums.get(w.id)} ` : ""}
            {w.title}
          </option>
        ))}
      </select>
      <select className="filter" aria-label="按状态筛选" value={filter.status ?? ""} onChange={(e) => go({ ...filter, status: e.target.value || undefined })}>
        <option value="">全部状态</option>
        {AGENT_STATUSES.map((s) => (
          <option key={s} value={s}>
            {agentStatus[s]}
          </option>
        ))}
      </select>
    </>
  );
}

/** 标题下面一行：挂的任务单（纯文字，整行已经是链接）。 */
function WorkOrderText({ a, titles, nums }: { a: Agent; titles: Map<string, string>; nums: Map<string, number> }) {
  if (!a.workOrderId) return <>{a.dotId ? "没有任务单" : "你直接建的"}</>;
  const n = nums.get(a.workOrderId);
  return (
    <>
      任务单 {n !== undefined && `#${n} `}
      {titles.get(a.workOrderId) ?? ""}
    </>
  );
}

function AgentList({ filter }: { filter: AgentFilter }) {
  const agents = useAgents(filter);
  const dots = useDots();
  const wos = useWorkOrderIndexRows();
  const nums = useWorkOrderNumbers();
  const titles = new Map((wos.data?.items ?? []).map((w) => [w.id, w.title]));
  // 没有 Dot 的 Agent（你直接建的，m2-spec 6.1）写"你"。
  const dotName = (id: string | null) => (id ? (dots.data?.items.find((d) => d.id === id)?.name ?? "") : "你");
  const items = [...(agents.data?.items ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const filtered = Object.values(filter).some((v) => v !== undefined && v !== "");
  return (
    <ListLayout
      title="Agent"
      actions={
        <ButtonLink variant="primary" icon="plus" href={links.newAgent()}>
          新建 Agent
        </ButtonLink>
      }
    >
      <div className="toolbar aw-toolbar">
        <Filters filter={filter} />
        <span className="push" />
        {agents.data && <span className="ag-count">{items.length} 个</span>}
      </div>
      {agents.isPending ? (
        <Loading />
      ) : agents.error ? (
        <ErrorBox error={agents.error} />
      ) : items.length === 0 && !filtered ? (
        <EmptyState icon="bot" title="还没有 Agent">
          Agent 由 Dot 派出，你也可以点右上角的"新建 Agent"直接建。
        </EmptyState>
      ) : (
        <div className="aw-table ag-table" role="list" aria-label="Agent">
          <div className="aw-tr aw-tr-head" aria-hidden="true">
            <span>标题</span>
            <span className="aw-c-owner">归属</span>
            <span className="aw-c-status">状态</span>
            <span className="aw-c-prog">权限</span>
            <span className="aw-c-time">更新</span>
          </div>
          {items.length === 0 && <p className="aw-table-empty">没有符合条件的 Agent</p>}
          {items.map((a) => (
            <div role="listitem" key={a.id}>
              <a className="aw-tr aw-tr-body" href={hrefFor({ page: "agents", agentId: a.id, filter })}>
                <span className="aw-td-title">
                  <span className="aw-td-main">
                    <span className="aw-t-row">
                      <span className="t">{a.title}</span>
                      {a.executionKind === "host" && <Tag>电脑任务</Tag>}
                      <MachineTag machineId={a.machineId} />
                      {isUntrackedAgent(a) && <Tag title="交给 Dot 接管、还没登记进任务单">未挂任务单</Tag>}
                    </span>
                    <span className="ag-sub">
                      <WorkOrderText a={a} titles={titles} nums={nums} />
                      {a.executionKind === "host" && a.hostEnvironment && <span> · {hostEnvironmentLabel(a.hostEnvironment.state)}</span>}
                      <span className="aw-td-sub">
                        {" · "}
                        {dotName(a.dotId)} · <DayTime iso={a.updatedAt} />
                      </span>
                    </span>
                  </span>
                </span>
                <span className="aw-c-owner">
                  <span className="wo-who">
                    <Avatar name={dotName(a.dotId) || "?"} />
                    <span className="t" title={a.dotId ? "归这个 Dot 管" : "没有 Dot，你直接管"}>{dotName(a.dotId)}</span>
                  </span>
                </span>
                <span className="aw-c-status">
                  <AgentStatusDot a={a} />
                </span>
                <span className="aw-c-prog ag-c-perm">
                  {a.preset === "full_access" ? <Tag tone="danger">完全访问</Tag> : a.executionKind === "host" ? hostPresetLabel[a.preset] : label(preset, a.preset)}
                  {a.effectiveNetwork && <span className="muted"> · 联网</span>}
                </span>
                <span className="aw-c-time">
                  <DayTime iso={a.updatedAt} />
                </span>
              </a>
            </div>
          ))}
        </div>
      )}
    </ListLayout>
  );
}

export function AgentsPage({ route }: { route: Extract<Route, { page: "agents" }> }) {
  const { filter, agentId } = route;
  if (route.creating) {
    return (
      <ListLayout title="新建 Agent">
        <AgentForm />
      </ListLayout>
    );
  }
  if (agentId) return <AgentDetail key={agentId} agentId={agentId} filter={filter} />;
  return <AgentList filter={filter} />;
}
