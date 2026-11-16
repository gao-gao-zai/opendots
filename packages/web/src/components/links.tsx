// SPDX-License-Identifier: GPL-3.0-or-later
// 指向 Dot、Agent、项目、任务单、信息搜集任务的链接，显示名字而不是编号。
import { useAgent, useDots, useInfoTask, useProjects, useWorkOrder } from "../api/queries.ts";
import { links } from "../lib/router.ts";
import { Id } from "./ui.tsx";

export function DotLink({ dotId }: { dotId: string | null | undefined }) {
  const dots = useDots();
  if (!dotId) return <span className="muted">—</span>;
  const dot = dots.data?.items.find((d) => d.id === dotId);
  return <a href={links.dot(dotId)}>{dot ? dot.name : <Id id={dotId} />}</a>;
}

/** 只显示 Dot 的名字，不做成链接（放在别的链接里面时用）。 */
export function DotName({ dotId }: { dotId: string | null | undefined }) {
  const dots = useDots();
  if (!dotId) return <span className="muted">—</span>;
  const dot = dots.data?.items.find((d) => d.id === dotId);
  return dot ? <span>{dot.name}</span> : <Id id={dotId} />;
}

export function AgentLink({ agentId }: { agentId: string | null | undefined }) {
  const agent = useAgent(agentId ?? null);
  if (!agentId) return <span className="muted">—</span>;
  return <a href={links.agent(agentId)}>{agent.data ? agent.data.title : <Id id={agentId} />}</a>;
}

export function ProjectName({ projectId }: { projectId: string | null | undefined }) {
  const projects = useProjects();
  if (!projectId) return <span className="muted">—</span>;
  const p = projects.data?.items.find((x) => x.id === projectId);
  return p ? <span title={p.rootPath}>{p.name}</span> : <Id id={projectId} />;
}

export function WorkOrderLink({ workOrderId }: { workOrderId: string | null | undefined }) {
  const wo = useWorkOrder(workOrderId ?? null);
  if (!workOrderId) return <span className="muted">—</span>;
  return <a href={links.workOrder(workOrderId)}>{wo.data ? wo.data.title : <Id id={workOrderId} />}</a>;
}

/** 信息搜集任务：显示问题的开头（问题是 Dot 写的，按纯文本）。 */
export function InfoTaskLink({ infoTaskId }: { infoTaskId: string | null | undefined }) {
  const task = useInfoTask(infoTaskId ?? null);
  if (!infoTaskId) return <span className="muted">—</span>;
  const q = task.data?.question;
  return <a href={links.infoTask(infoTaskId)} title={q}>{q ? (q.length > 40 ? `${q.slice(0, 40)}…` : q) : <Id id={infoTaskId} />}</a>;
}
