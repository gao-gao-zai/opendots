// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 页和抽屉共用的小部件：状态说明、任务单一栏、工作区名字、权限、用量。样子在 styles/agents-workorders.css（.ag-*）。
import type { Agent, AgentStatus } from "@opendots/contracts";
import { useProjects, useRequests, useWorkOrders, useWorkspaces } from "../../api/queries.ts";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { Id } from "../../components/ui.tsx";
import { formatTokens } from "../../lib/format.ts";
import { links } from "../../lib/router.ts";
import { isUntrackedAgent } from "../../lib/status.ts";
import { label, preset, queuedReason, workspaceKind } from "../../i18n/zh.ts";
import { useWorkOrderNumbers } from "../work-orders/WorkOrderBits.tsx";
import { agentStatusView } from "./agentState.ts";

/**
 * Agent 的状态（圆点 + 文字）：有等你处理的请求时写"等你批准 / 等你批准派出 / 等你回答"（琥珀色），
 * 没有时照 Agent 的状态写（agentState.ts）。和收件箱、对话页共用同一份待处理请求的缓存。
 */
export function AgentStatusDot({ a }: { a: { id: string; status: AgentStatus; queuedReason?: string | null } }) {
  const pending = useRequests("pending");
  const v = agentStatusView(a, pending.data?.items ?? []);
  return <StatusDot kind={v.kind} label={v.label} title={v.title} />;
}

/**
 * 状态旁边的一句说明：为什么在排队、为什么停了、什么时候恢复。
 * 排队等你批准派出的不再说：状态已经写着"等你批准派出"，批准卡就在下面。
 */
export function statusNote(a: Agent): string | null {
  if (a.status === "queued" && a.queuedReason === "spawn_approval") return null;
  if (a.status === "queued" && a.queuedReason) return label(queuedReason, a.queuedReason);
  if (a.status === "limited") return a.limited?.resumeAt ? `额度受限，预计 ${new Date(a.limited.resumeAt).toLocaleString("zh-CN")} 自动续跑` : "额度受限，没有恢复时间";
  if (a.status === "stopping" && a.stopping?.timedOut) return "停止超时：进程还没确认结束，已不占并发名额";
  if (a.status === "stopped" && a.stopReason) return a.stopReason;
  if (a.status === "failed" && a.failReason) return a.failReason;
  if (a.interruptRequested) return "已要求中断";
  // archivePending：你归档了它，或者它的任务单结束了（m2-spec 6.4、3.4），两种都是停下或收尾后归档，这里分不出是哪种。
  if (a.archivePending) return a.status === "stopping" ? "正在停下，停下后归档" : "收尾后归档";
  return null;
}

/**
 * 任务单一栏：挂着的写"#12 标题"（蓝色链接；给了 onOpen 就在抽屉里点进去）；
 * "未挂任务单"只指交接过来、还没登记进任务单的（isUntrackedAgent）；Dot 没挂单就派的写中性的"没有任务单"；没有 Dot 的写"—"。
 */
export function AgentWorkOrder({ a, onOpen }: { a: Agent; onOpen?: (workOrderId: string) => void }) {
  const list = useWorkOrders({});
  const nums = useWorkOrderNumbers();
  if (!a.workOrderId) return isUntrackedAgent(a) ? <span className="tag">未挂任务单</span> : a.dotId ? "没有任务单" : "—";
  const id = a.workOrderId;
  const wo = list.data?.items.find((w) => w.id === id);
  const n = nums.get(id);
  const text = (
    <>
      {n !== undefined && `#${n} `}
      {wo ? wo.title : <Id id={id} />}
    </>
  );
  return onOpen ? (
    <button type="button" className="link ag-ellipsis" onClick={() => onOpen(id)}>
      {text}
    </button>
  ) : (
    <a className="link ag-ellipsis" href={links.workOrder(id)}>
      {text}
    </a>
  );
}

/** 工作区：项目名（worktree 再带上简短名或分支），悬停看目录。 */
export function WorkspaceName({ workspaceId }: { workspaceId: string }) {
  const workspaces = useWorkspaces();
  const projects = useProjects();
  const ws = workspaces.data?.items.find((w) => w.id === workspaceId);
  if (!ws) return <Id id={workspaceId} />;
  const project = projects.data?.items.find((p) => p.id === ws.projectId);
  const extra = ws.kind === "project_root" ? null : ws.kind === "worktree" ? (ws.shortName ?? ws.branch) : label(workspaceKind, ws.kind);
  return (
    <span className="ag-ellipsis" title={`目录：${ws.path}${ws.branch ? `\n分支：${ws.branch}` : ""}`}>
      {project?.name ?? label(workspaceKind, ws.kind)}
      {extra && <span className="muted"> · {extra}</span>}
    </span>
  );
}

/** 权限：预设、联网。完全访问是唯一用红色描边标签的地方。 */
export function PermissionText({ a }: { a: Agent }) {
  return (
    <>
      {a.preset === "full_access" ? <Tag tone="danger">完全访问</Tag> : label(preset, a.preset)}
      <span className="muted">· {a.network ? "联网" : "不联网"}</span>
      {a.allowSharedWrite && <span className="muted" title="允许和其他可写 Agent 共用工作区">· 共用工作区</span>}
    </>
  );
}

/** 上下文用量："21.6k / 272k"，估算的标出来。 */
export function usageText(a: Agent): string {
  const u = a.usage;
  if (!u || u.contextTokens === null) return "—";
  return `${formatTokens(u.contextTokens)}${u.window ? ` / ${formatTokens(u.window)}` : ""}${u.isEstimate ? "（估算）" : ""}`;
}

/** 已经跑了多久（运行中的从 runningSince 算），写"14 分钟""2 小时 5 分"。不在运行时返回 null。 */
export function runningFor(a: Agent, now: Date): string | null {
  if (!a.runningSince) return null;
  const min = Math.max(0, Math.floor((now.getTime() - new Date(a.runningSince).getTime()) / 60_000));
  if (Number.isNaN(min)) return null;
  return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}
