// SPDX-License-Identifier: GPL-3.0-or-later
// 层级图（m2-spec 8.2，#/hierarchy）：你 → 总 Dot → 专业 Dot → Agent 的树，每个节点显示状态；
// 另有一枝"你直接建的 Agent"。点节点跳到对应页面。数据来自 GET /dots/hierarchy，之后由事件就地修补。
import type { DotHierarchy, HierarchyAgent, HierarchyDot } from "@opendots/contracts";
import { useHierarchy } from "../../api/queries.ts";
import { Empty, ErrorBox, Loading, StatusBadge } from "../../components/ui.tsx";
import { groupAgentsByWorkOrder, issuedCountByDot } from "../../lib/hierarchy.ts";
import { links } from "../../lib/router.ts";
import { isOldToolset } from "../../lib/status.ts";
import { agentStatus, dotRole, dotStatus, label, workOrderOriginShort, workOrderStatus } from "../../i18n/zh.ts";

function AgentNode({ a }: { a: HierarchyAgent }) {
  return (
    <li>
      <a href={links.agent(a.id)} className="tree-node">
        <StatusBadge status={a.status} text={label(agentStatus, a.status)} />
        <span>{a.title}</span>
      </a>
    </li>
  );
}

function DotNodeHead({ d, issued }: { d: HierarchyDot; issued?: number }) {
  return (
    <a href={links.dot(d.id)} className="tree-node">
      <strong>{d.name}</strong>
      <span className="tag">{dotRole[d.role]}</span>
      <StatusBadge status={d.status} text={label(dotStatus, d.status)} />
      {isOldToolset(d.toolsetVersion) && (
        <span className="tag warn" title="新开会话之前，总 Dot 不能给它下单、发消息">
          旧会话
        </span>
      )}
      {issued !== undefined && issued > 0 && <span className="muted small">总 Dot 下发、在办 {issued} 张</span>}
    </a>
  );
}

function SpecialistNode({ d, issued }: { d: HierarchyDot; issued: number }) {
  const groups = groupAgentsByWorkOrder(d);
  return (
    <li>
      <DotNodeHead d={d} issued={issued} />
      {groups.length > 0 ? (
        <ul>
          {groups.map((g) => {
            const wo = g.workOrderId ? d.workOrders.find((w) => w.id === g.workOrderId) : undefined;
            return (
              <li key={g.workOrderId ?? "untracked"}>
                {wo ? (
                  <a href={links.workOrder(wo.id)} className="tree-node">
                    <StatusBadge status={wo.status} text={label(workOrderStatus, wo.status)} />
                    <span>{wo.title}</span>
                    <span className="tag">来源：{workOrderOriginShort[wo.origin]}</span>
                  </a>
                ) : (
                  <span className="tree-node muted">{g.title}</span>
                )}
                {g.agents.length > 0 && (
                  <ul>
                    {g.agents.map((a) => (
                      <AgentNode key={a.id} a={a} />
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="muted small tree-empty">没有在办的任务单和 Agent</div>
      )}
    </li>
  );
}

export function HierarchyPage() {
  const h = useHierarchy();
  return (
    <div className="page">
      <div className="page-head">
        <h1>层级图</h1>
        <span className="muted small">你 → 总 Dot → 专业 Dot → 任务单 → Agent。只列在办的任务单和没归档的 Agent</span>
      </div>
      {h.isPending ? (
        <Loading />
      ) : h.error ? (
        <ErrorBox error={h.error} />
      ) : (
        <HierarchyTree h={h.data} />
      )}
    </div>
  );
}

function HierarchyTree({ h }: { h: DotHierarchy }) {
  const issued = issuedCountByDot(h.chief);
  const specialists =
    h.specialists.length > 0 ? (
      h.specialists.map((d) => <SpecialistNode key={d.id} d={d} issued={issued.get(d.id) ?? 0} />)
    ) : (
      <li>
        <Empty>还没有专业 Dot</Empty>
      </li>
    );
  return (
    <ul className="tree">
      <li>
        <span className="tree-node">
          <strong>你</strong>
        </span>
        <ul>
          {h.chief ? (
            // 有总 Dot 时专业 Dot 挂在它下面：总 Dot 给它们下单、跟进（m2-spec 2.3）。
            <li>
              <DotNodeHead d={h.chief} />
              {h.chief.workOrders.length > 0 && <span className="muted small"> 下发、在办 {h.chief.workOrders.length} 张</span>}
              <ul>{specialists}</ul>
            </li>
          ) : (
            <>
              <li>
                <a href={links.newDot({ role: "chief" })} className="tree-node muted">
                  还没有总 Dot，点这里创建
                </a>
              </li>
              {specialists}
            </>
          )}
          <li>
            <a href={links.agents({ owner: "none" })} className="tree-node">
              <strong>你直接建的 Agent</strong>
              <span className="muted small">{h.unownedAgents.length} 个</span>
            </a>
            {h.unownedAgents.length > 0 && (
              <ul>
                {h.unownedAgents.map((a) => (
                  <AgentNode key={a.id} a={a} />
                ))}
              </ul>
            )}
          </li>
        </ul>
      </li>
    </ul>
  );
}
