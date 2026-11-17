// SPDX-License-Identifier: GPL-3.0-or-later
// 层级图（m2-spec 8.2，#/hierarchy）：你 → 总 Dot → 专业 Dot → 任务单 → Agent 的树，每个节点显示状态；
// 另有一枝"你直接建的 Agent"。点节点跳到对应页面。数据来自 GET /dots/hierarchy，之后由事件就地修补。
// 设计样稿 v2 没画这一页：照列表页的写法，一栏 960 宽；一层一层往右缩进，左边一条 1px 的竖线连着下一层。
// Dot 用和侧栏一样的头像（名字的第一个字），任务单、Agent 用线性图标；状态一律是圆点加文字。
import type { ReactNode } from "react";
import type { DotHierarchy, HierarchyAgent, HierarchyDot } from "@opendots/contracts";
import { useHierarchy } from "../../api/queries.ts";
import { DotStateBadge } from "../../components/DotState.tsx";
import { Icon } from "../../components/icons.tsx";
import type { IconName } from "../../components/icons.tsx";
import { ListLayout } from "../../components/Layout.tsx";
import { Avatar, StatusDot, Tag } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { groupAgentsByWorkOrder, issuedCountByDot } from "../../lib/hierarchy.ts";
import { links } from "../../lib/router.ts";
import { isOldToolset } from "../../lib/status.ts";
import { dotRole, label, workOrderOriginShort, workOrderStatus } from "../../i18n/zh.ts";
import { AgentStatusDot } from "../agents/AgentBits.tsx";

/** 树上的一个节点：给 href 就是链接（悬停变浅灰），不给就是一行字。lead 是头像或图标。 */
function Node({ href, lead, icon, children, muted, title }: { href?: string; lead?: ReactNode; icon?: IconName; children: ReactNode; muted?: boolean; title?: string }) {
  const inner = (
    <>
      {lead ?? (icon && <Icon name={icon} />)}
      {children}
    </>
  );
  const cls = `hier-node${muted ? " is-muted" : ""}`;
  return href ? (
    <a className={cls} href={href} title={title}>
      {inner}
    </a>
  ) : (
    <span className={cls} title={title}>
      {inner}
    </span>
  );
}

function AgentNode({ a }: { a: HierarchyAgent }) {
  return (
    <li>
      <Node href={links.agent(a.id)} icon="bot">
        <span className="hier-name">{a.title}</span>
        <AgentStatusDot a={a} />
      </Node>
    </li>
  );
}

function DotNode({ d, extra }: { d: HierarchyDot; extra?: ReactNode }) {
  return (
    <Node href={links.dot(d.id)} lead={<Avatar name={d.name} />} title={dotRole[d.role]}>
      <span className="hier-name hier-dot">{d.name}</span>
      {/* 和侧栏一个颜色：按 Dot 名下的事算（components/DotState.tsx） */}
      <DotStateBadge dot={d} />
      {isOldToolset(d.toolsetVersion) && (
        <Tag tone="warn" title="新开会话之前，总 Dot 不能给它下单、发消息">
          旧会话
        </Tag>
      )}
      {extra && <span className="hier-extra">{extra}</span>}
    </Node>
  );
}

function SpecialistNode({ d, issued }: { d: HierarchyDot; issued: number }) {
  const groups = groupAgentsByWorkOrder(d);
  return (
    <li>
      <DotNode d={d} extra={issued > 0 ? `总 Dot 下发、在办 ${issued} 张` : undefined} />
      {groups.length > 0 ? (
        <ul className="hier-list">
          {groups.map((g) => {
            const wo = g.workOrderId ? d.workOrders.find((w) => w.id === g.workOrderId) : undefined;
            return (
              <li key={g.key}>
                {wo ? (
                  <Node href={links.workOrder(wo.id)} icon="clipboard">
                    <span className="hier-name">{wo.title}</span>
                    <StatusDot status={wo.status} label={label(workOrderStatus, wo.status)} />
                    <Tag>来源：{workOrderOriginShort[wo.origin]}</Tag>
                  </Node>
                ) : (
                  <Node icon="clipboard" muted>
                    <span className="hier-name">{g.title}</span>
                  </Node>
                )}
                {g.agents.length > 0 && (
                  <ul className="hier-list">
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
        <ul className="hier-list">
          <li className="hier-empty">没有在办的任务单和 Agent</li>
        </ul>
      )}
    </li>
  );
}

export function HierarchyPage() {
  const h = useHierarchy();
  return (
    <ListLayout title="层级图">
      <p className="page-note">你 → 总 Dot → 专业 Dot → 任务单 → Agent。只列在办的任务单和没归档的 Agent；点一项打开它。</p>
      {h.isPending ? <Loading /> : h.error ? <ErrorBox error={h.error} /> : <HierarchyTree h={h.data} />}
    </ListLayout>
  );
}

function HierarchyTree({ h }: { h: DotHierarchy }) {
  const issued = issuedCountByDot(h.chief);
  const specialists =
    h.specialists.length > 0 ? (
      h.specialists.map((d) => <SpecialistNode key={d.id} d={d} issued={issued.get(d.id) ?? 0} />)
    ) : (
      <li className="hier-empty">还没有专业 Dot</li>
    );
  return (
    <ul className="hier" aria-label="层级图">
      <li>
        <Node lead={<Avatar name="你" />}>
          <span className="hier-name hier-dot">你</span>
        </Node>
        <ul className="hier-list">
          {h.chief ? (
            // 有总 Dot 时专业 Dot 挂在它下面：总 Dot 给它们下单、跟进（m2-spec 2.3）。
            <li>
              <DotNode d={h.chief} extra={h.chief.workOrders.length > 0 ? `下发、在办 ${h.chief.workOrders.length} 张` : undefined} />
              <ul className="hier-list">{specialists}</ul>
            </li>
          ) : (
            <>
              <li>
                <Node href={links.newDot({ role: "chief" })} lead={<Avatar name="总" empty />} muted>
                  <span className="hier-name">还没有总 Dot，点这里创建</span>
                </Node>
              </li>
              {specialists}
            </>
          )}
          <li>
            <Node href={links.agents({ owner: "none" })} icon="bot">
              <span className="hier-name hier-dot">你直接建的 Agent</span>
              <span className="hier-extra">{h.unownedAgents.length} 个</span>
            </Node>
            {h.unownedAgents.length > 0 && (
              <ul className="hier-list">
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
