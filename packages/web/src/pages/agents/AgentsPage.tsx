// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 页（m1-spec 8）：左边是按 Dot、任务单、状态筛选的列表，右边是选中的 Agent。
// 里程碑 2（m2-spec 6.1、8.2）：没有 Dot 的 Agent 写"你"（你直接管）；加"没有 Dot 的""未挂任务单的"筛选和"新建 Agent"。
import { useAgents, useDots, useWorkOrders } from "../../api/queries.ts";
import { Empty, ErrorBox, Loading, StatusBadge, Time } from "../../components/ui.tsx";
import { AGENT_STATUSES } from "../../lib/status.ts";
import { hrefFor, links, navigate } from "../../lib/router.ts";
import type { AgentFilter, Route } from "../../lib/router.ts";
import { agentStatus, label, preset } from "../../i18n/zh.ts";
import { AgentDetail } from "./AgentDetail.tsx";
import { AgentForm } from "./AgentForm.tsx";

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

function Filters({ filter, agentId }: { filter: AgentFilter; agentId: string | null }) {
  const dots = useDots();
  const wos = useWorkOrders({ dotId: filter.dotId }, true);
  const go = (next: AgentFilter) => navigate(hrefFor({ page: "agents", agentId, filter: next }));
  const owner = ownerChoice(filter);
  return (
    <div style={{ display: "grid", gap: 6, padding: 8, borderBottom: "1px solid var(--border)" }}>
      <select aria-label="按归属筛选" value={owner} onChange={(e) => go(withOwner(filter, e.target.value as OwnerChoice))}>
        <option value="">全部归属</option>
        <option value="none">没有 Dot 的（你直接管）</option>
        <option value="untracked">有 Dot、未挂任务单的</option>
      </select>
      <select aria-label="按 Dot 筛选" disabled={owner === "none"} value={filter.dotId ?? ""} onChange={(e) => go({ ...filter, dotId: e.target.value || undefined, workOrderId: undefined })}>
        <option value="">全部 Dot</option>
        {dots.data?.items.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <select aria-label="按任务单筛选" disabled={owner !== ""} value={filter.workOrderId ?? ""} onChange={(e) => go({ ...filter, workOrderId: e.target.value || undefined })}>
        <option value="">全部任务单</option>
        {wos.data?.items.map((w) => (
          <option key={w.id} value={w.id}>
            {w.title}
          </option>
        ))}
      </select>
      <select aria-label="按状态筛选" value={filter.status ?? ""} onChange={(e) => go({ ...filter, status: e.target.value || undefined })}>
        <option value="">全部状态</option>
        {AGENT_STATUSES.map((s) => (
          <option key={s} value={s}>
            {agentStatus[s]}
          </option>
        ))}
      </select>
    </div>
  );
}

export function AgentsPage({ route }: { route: Extract<Route, { page: "agents" }> }) {
  const { filter, agentId } = route;
  const agents = useAgents(filter);
  const dots = useDots();
  // 没有 Dot 的 Agent（你直接建的，m2-spec 6.1）写"你"。
  const dotName = (id: string | null) => (id ? (dots.data?.items.find((d) => d.id === id)?.name ?? "") : "你");
  const items = [...(agents.data?.items ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <div className="split agents">
      <aside className="column side" style={{ padding: 0 }}>
        <div className="column-head">
          <h2>Agent</h2>
          <span className="muted small">{items.length}</span>
          <span className="spacer" />
          <a href={links.newAgent()} className={route.creating ? "active" : undefined}>
            新建
          </a>
        </div>
        <Filters filter={filter} agentId={agentId} />
        {agents.isPending ? (
          <Loading />
        ) : agents.error ? (
          <div style={{ padding: 8 }}>
            <ErrorBox error={agents.error} />
          </div>
        ) : items.length === 0 ? (
          <Empty>没有符合条件的 Agent。Agent 由 Dot 派出，你也可以点右上角的"新建"直接建。</Empty>
        ) : (
          <ul className="list">
            {items.map((a) => (
              <li key={a.id}>
                <a href={hrefFor({ page: "agents", agentId: a.id, filter })} className={a.id === agentId ? "active" : undefined}>
                  <div className="title">
                    <span>{a.title}</span>
                  </div>
                  <div className="sub">
                    <StatusBadge status={a.status} text={label(agentStatus, a.status)} />
                    <span title={a.dotId ? "归这个 Dot 管" : "没有 Dot，你直接管"}>{dotName(a.dotId)}</span>
                    {a.dotId !== null && a.workOrderId === null && a.status !== "archived" && <span className="tag">未挂任务单</span>}
                    <span>{label(preset, a.preset)}</span>
                    <span className="spacer" />
                    <Time iso={a.updatedAt} />
                  </div>
                </a>
              </li>
            ))}
          </ul>
        )}
      </aside>
      {route.creating ? (
        <section className="column center">
          <div className="page">
            <div className="page-head">
              <h1>新建 Agent</h1>
            </div>
            <AgentForm />
          </div>
        </section>
      ) : agentId ? (
        <AgentDetail key={agentId} agentId={agentId} />
      ) : (
        <section className="column center">
          <Empty>从左边选一个 Agent</Empty>
        </section>
      )}
    </div>
  );
}
