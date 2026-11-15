// SPDX-License-Identifier: GPL-3.0-or-later
// 指向 Dot、Agent、项目的链接，显示名字而不是编号。
import { useAgent, useDots, useProjects } from "../api/queries.ts";
import { links } from "../lib/router.ts";
import { Id } from "./ui.tsx";

export function DotLink({ dotId }: { dotId: string | null | undefined }) {
  const dots = useDots();
  if (!dotId) return <span className="muted">—</span>;
  const dot = dots.data?.items.find((d) => d.id === dotId);
  return <a href={links.dot(dotId)}>{dot ? dot.name : <Id id={dotId} />}</a>;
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
