// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 页（m1-spec 8）：左边是按 Dot、任务单、状态筛选的列表，右边是选中的 Agent。
import { useAgents, useDots, useWorkOrders } from "../../api/queries.ts";
import { Empty, ErrorBox, Loading, StatusBadge, Time } from "../../components/ui.tsx";
import { AGENT_STATUSES } from "../../lib/status.ts";
import { hrefFor, navigate } from "../../lib/router.ts";
import type { AgentFilter, Route } from "../../lib/router.ts";
import { agentStatus, label, preset } from "../../i18n/zh.ts";
import { AgentDetail } from "./AgentDetail.tsx";

function Filters({ filter, agentId }: { filter: AgentFilter; agentId: string | null }) {
  const dots = useDots();
  const wos = useWorkOrders({ dotId: filter.dotId }, true);
  const go = (next: AgentFilter) => navigate(hrefFor({ page: "agents", agentId, filter: next }));
  return (
    <div style={{ display: "grid", gap: 6, padding: 8, borderBottom: "1px solid var(--border)" }}>
      <select aria-label="按 Dot 筛选" value={filter.dotId ?? ""} onChange={(e) => go({ ...filter, dotId: e.target.value || undefined, workOrderId: undefined })}>
        <option value="">全部 Dot</option>
        {dots.data?.items.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <select aria-label="按任务单筛选" value={filter.workOrderId ?? ""} onChange={(e) => go({ ...filter, workOrderId: e.target.value || undefined })}>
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
  // 没有 Dot 的 Agent（你直接建的，m2-spec 6.1）显示为空，F 块改成"你直接管"。
  const dotName = (id: string | null) => (id ? (dots.data?.items.find((d) => d.id === id)?.name ?? "") : "");
  const items = [...(agents.data?.items ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <div className="split agents">
      <aside className="column side" style={{ padding: 0 }}>
        <div className="column-head">
          <h2>Agent</h2>
          <span className="muted small">{items.length}</span>
        </div>
        <Filters filter={filter} agentId={agentId} />
        {agents.isPending ? (
          <Loading />
        ) : agents.error ? (
          <div style={{ padding: 8 }}>
            <ErrorBox error={agents.error} />
          </div>
        ) : items.length === 0 ? (
          <Empty>没有符合条件的 Agent。Agent 由 Dot 派出。</Empty>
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
                    <span>{dotName(a.dotId)}</span>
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
      {agentId ? (
        <AgentDetail key={agentId} agentId={agentId} />
      ) : (
        <section className="column center">
          <Empty>从左边选一个 Agent</Empty>
        </section>
      )}
    </div>
  );
}
