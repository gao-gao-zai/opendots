// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 页和抽屉共用的小部件：状态说明、任务单一栏、工作区名字、权限、用量。样子在 styles/agents-workorders.css（.ag-*）。
// 里程碑 4（m4-spec 11.2）：外部智能体条目的名字、实际的档位（降过档的另写一行请求的是哪一档）、联网看 effectiveNetwork、
// 上下文占用按能力标"约"或者不显示（6.2）、Claude 估算的花费、经本机代理的模型调用（9.2 第 6 条）。
import { useQuery } from "@tanstack/react-query";
import type { Agent, AgentRuntime, AgentStatus, ClaudeAuth } from "@opendots/contracts";
import { useProjects, useRequests, useSystem, useWorkOrderIndexRows, useWorkspaces } from "../../api/queries.ts";
import { useMachineNames } from "../../api/machines.ts";
import { useRuntimes } from "../../api/runtimes.ts";
import { useServices } from "../../api/services.ts";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { Id } from "../../components/ui.tsx";
import { formatTokens } from "../../lib/format.ts";
import { links } from "../../lib/router.ts";
import { onMachineOf, queuedReasonText } from "../../lib/machineRefs.ts";
import { isUntrackedAgent } from "../../lib/status.ts";
import { agentFacts as tf, label, preset, requestCard as rc, workspaceKind } from "../../i18n/zh.ts";
import { formatCost } from "../info/info.ts";
import { useWorkOrderNumbers } from "../work-orders/WorkOrderBits.tsx";
import { agentStatusView } from "./agentState.ts";
import { hostPresetLabel } from "./agentForm.ts";

/**
 * Agent 的状态（圆点 + 文字）：有等你处理的请求时写"等你批准 / 等你批准派出 / 等你回答"（琥珀色），
 * 没有时照 Agent 的状态写（agentState.ts）。和收件箱、对话页共用同一份待处理请求的缓存。
 */
export function AgentStatusDot({ a }: { a: { id: string; status: AgentStatus; queuedReason?: string | null } }) {
  const pending = useRequests("pending");
  const v = agentStatusView(a, pending.data?.items ?? []);
  return <StatusDot kind={v.kind} label={v.label} title={v.title} />;
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * 状态旁边的一句说明：为什么在排队、为什么停了、什么时候恢复。
 * 排队等你批准派出的不再说：状态已经写着"等你批准派出"，批准卡就在下面。
 */
export function statusNote(a: Agent, machineNames: ReadonlyMap<string, string> = NO_NAMES): string | null {
  if (a.status === "queued" && a.queuedReason === "spawn_approval") return null;
  // 因花费上限、任务单预算排队的，写下一步（m5-spec 6.5～6.7、11.2，审查 AG-2）；链接在 QueuedNextLink
  if (a.status === "queued" && a.queuedReason === "cost_cap")
    return `${a.dotId ? "所属 Dot 或平台总的" : "平台总的"}花费到了上限，新的一轮在排队：${a.dotId ? "在 Dot 页“今天放行”“本月放行”，或者" : ""}调高上限后接着跑；到了下一个周期也会接着跑`;
  if (a.status === "queued" && a.queuedReason === "work_order_budget") return "任务单的预算用完了，新的一轮在排队：在任务单页调高或清掉预算后接着跑";
  // 里程碑 7（m7-spec 2.5、4.6 第 7 条）：等服务器连上的写"等机器 gpu1 连上"
  if (a.status === "queued" && a.queuedReason) return queuedReasonText(a, machineNames);
  if (a.status === "limited") return a.limited?.resumeAt ? `额度受限，预计 ${new Date(a.limited.resumeAt).toLocaleString("zh-CN")} 自动续跑` : "额度受限，没有恢复时间";
  if (a.status === "stopping" && a.stopping?.timedOut) return "停止超时：进程还没确认结束，已不占并发名额";
  if (a.status === "stopped" && a.stopReason) return a.stopReason;
  if (a.status === "failed" && a.failReason) return a.failReason;
  if (a.interruptRequested) return "已要求中断";
  // archivePending：你归档了它，或者它的任务单结束了（m2-spec 6.4、3.4），两种都是停下或收尾后归档，这里分不出是哪种。
  if (a.archivePending) return a.status === "stopping" ? "正在停下，停下后归档" : "收尾后归档";
  return null;
}

/** 因花费上限、任务单预算排队时去哪里处理（审查 AG-2）：Dot 页（放行、改上限）、预算设置、任务单页。别的为 null。 */
export function queuedNextLink(a: Pick<Agent, "status" | "queuedReason" | "dotId" | "workOrderId" | "machineId">): { href: string; text: string } | null {
  if (a.status !== "queued") return null;
  if (a.queuedReason === "machine_unavailable" && a.machineId) return { href: links.settings("machines", a.machineId), text: "去机器页" };
  if (a.queuedReason === "cost_cap") return a.dotId ? { href: links.dot(a.dotId), text: "去 Dot 页" } : { href: links.settings("budget"), text: "去调上限" };
  if (a.queuedReason === "work_order_budget" && a.workOrderId) return { href: links.workOrder(a.workOrderId), text: "去任务单调预算" };
  return null;
}

export function QueuedNextLink({ a }: { a: Agent }) {
  const l = queuedNextLink(a);
  return l ? (
    <a className="link small" href={l.href}>
      {l.text}
    </a>
  ) : null;
}

/**
 * 任务单一栏：挂着的写"#12 标题"（蓝色链接；给了 onOpen 就在抽屉里点进去）；
 * "未挂任务单"只指交接过来、还没登记进任务单的（isUntrackedAgent）；Dot 没挂单就派的写中性的"没有任务单"；没有 Dot 的写"—"。
 */
export function AgentWorkOrder({ a, onOpen }: { a: Agent; onOpen?: (workOrderId: string) => void }) {
  const list = useWorkOrderIndexRows();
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

/**
 * 工作区：项目名（worktree 再带上简短名或分支），悬停看目录。
 * 里程碑 7（m7-spec 2.5、13.2）：服务器上的写"在 gpu1 上"。电脑任务给 machineId（Agent 的）才写在哪台服务器上。
 */
export function WorkspaceName({ workspaceId, machineId = null }: { workspaceId: string | null; machineId?: string | null }) {
  const workspaces = useWorkspaces();
  const projects = useProjects();
  const names = useMachineNames();
  if (workspaceId === null) {
    const on = onMachineOf(names, machineId);
    return (
      <span>
        电脑任务{on && <span className="muted"> · {on}</span>}
      </span>
    );
  }
  const ws = workspaces.data?.items.find((w) => w.id === workspaceId);
  if (!ws) return <Id id={workspaceId} />;
  const project = projects.data?.items.find((p) => p.id === ws.projectId);
  const extra = ws.kind === "project_root" ? null : ws.kind === "worktree" ? (ws.shortName ?? ws.branch) : label(workspaceKind, ws.kind);
  const on = onMachineOf(names, ws.machineId ?? machineId);
  return (
    <span className="ag-ellipsis" title={`${on ? `${on}\n` : ""}目录：${ws.path}${ws.branch ? `\n分支：${ws.branch}` : ""}`}>
      {project?.name ?? label(workspaceKind, ws.kind)}
      {extra && <span className="muted"> · {extra}</span>}
      {on && <span className="muted"> · {on}</span>}
    </span>
  );
}

/** Agent 在哪台服务器上（列表上的小标签）；本机的不显示。 */
export function MachineTag({ machineId }: { machineId: string | null | undefined }) {
  const names = useMachineNames();
  const on = onMachineOf(names, machineId);
  return on ? <Tag>{on}</Tag> : null;
}

/** 外部智能体条目（从 GET /system 的 runtimes 里找）。找不到（删了、老的后台）时为 null。 */
export function useRuntime(runtimeId: string): AgentRuntime | null {
  const system = useSystem();
  return system.data?.runtimes?.find((r) => r.id === runtimeId) ?? null;
}

/** 条目的名字；找不到写编号。 */
export function RuntimeName({ runtimeId }: { runtimeId: string }) {
  const rt = useRuntime(runtimeId);
  return rt ? <span className="ag-ellipsis">{rt.name}</span> : <Id id={runtimeId} />;
}

/**
 * 权限：实际的档位在前、实际联不联网（effectiveNetwork，m4-spec 3.4）；降过档的另起一行弱化写"请求的是每步审批"。
 * 完全访问是唯一用红色描边标签的地方。联网开关关着、这一档却关不住网的，悬停写明。
 * withRuntime：概况卡片把智能体条目的名字放在最前面，和权限并成一格（"deepseek-harness · 只读 · 联网"）。
 * 几段各自不断开，放不下时整段换行（.ag-perm），不会被省略号吃掉。
 */
export function PermissionText({ a, withRuntime = false }: { a: Agent; withRuntime?: boolean }) {
  const requested = a.levelRequested && a.levelRequested !== a.preset ? label(preset, a.levelRequested) : null;
  // 只往严里降，降出来的不会是完全访问
  const level = a.preset === "full_access" ? <Tag tone="danger" title={a.executionKind === "host" ? "以 OpenDots 当前用户身份运行，不等于管理员；联网和拒绝读取限制无法保证" : undefined}>完全访问</Tag> : a.executionKind === "host" ? hostPresetLabel[a.preset] : label(preset, a.preset);
  return (
    <span className="ag-perm">
      {withRuntime && <RuntimeName runtimeId={a.runtimeId} />}
      <span>
        {withRuntime && "· "}
        {level}
      </span>
      <span className="muted" title={a.effectiveNetwork && !a.network ? tf.networkInherent : undefined}>
        · {a.effectiveNetwork ? "联网" : "不联网"}
      </span>
      {a.allowSharedWrite && <span className="muted" title="允许和其他可写 Agent 共用工作区">· 共用工作区</span>}
      {requested && <span className="muted ag-perm-req">{rc.requestedLevel(requested)}</span>}
    </span>
  );
}

/** 这个智能体报不报上下文占用（m4-spec 6.2）：none 的不显示。 */
export function showsContextUsage(a: Pick<Agent, "capabilities">): boolean {
  return a.capabilities.usage.reportsContextUsage !== "none";
}

/** 有上下文占用的数可写（报、而且已经有数）：排队、还没开始的没有。 */
export function hasContextUsage(a: Pick<Agent, "capabilities" | "usage">): boolean {
  return showsContextUsage(a) && !!a.usage && a.usage.contextTokens !== null;
}

/**
 * 上下文用量："21.6k / 272k"。是估算的标"约"（m4-spec 6.2）：能力说一直是估算的（estimated），
 * 或者这一次的数就是估算的（Codex 压缩之后、ACP 的 usage_update）。
 */
export function usageText(a: Pick<Agent, "usage" | "capabilities">): string {
  const u = a.usage;
  if (!u || u.contextTokens === null) return "—";
  const approx = u.isEstimate || a.capabilities.usage.reportsContextUsage === "estimated";
  return `${approx ? "约 " : ""}${formatTokens(u.contextTokens)}${u.window ? ` / ${formatTokens(u.window)}` : ""}`;
}

/** Claude 估算的花费（m4-spec 5.8，result 的 total_cost_usd，会话累计）。别家、还没有的为 null。 */
export function claudeCostText(a: Pick<Agent, "driver" | "costUsd">): string | null {
  return a.driver === "claude" && a.costUsd !== null ? formatCost(a.costUsd) : null;
}

/**
 * Claude 估算的花费那一行怎么写（审查 AG-1）：订阅登录的也报 total_cost_usd，但走订阅额度、不计入花费（每一轮也这么写），
 * 所以写成"按价目表折算 约 $x · 走订阅额度，不计入花费"；API 密钥的、条目还没读到的照旧"花费 $x · Claude 估算"。
 */
export function claudeCostView(
  a: Pick<Agent, "driver" | "costUsd">,
  auth: ClaudeAuth | null,
): { label: string; value: string; note: string; title: string } | null {
  const cost = claudeCostText(a);
  if (!cost) return null;
  if (auth === "subscription") return { label: tf.costSubLabel, value: `约 ${cost}`, note: tf.costSubNote, title: tf.costSubTitle };
  return { label: tf.costShort, value: cost, note: tf.costNote, title: tf.costTitle };
}

/** Claude Agent 用的条目的登录方式（GET /runtimes）；别家、还没读到的为 null。 */
export function useClaudeAuth(a: Pick<Agent, "driver" | "runtimeId">): ClaudeAuth | null {
  const runtimes = useRuntimes();
  if (a.driver !== "claude") return null;
  return runtimes.data?.items.find((r) => r.id === a.runtimeId)?.claude?.auth ?? null;
}

/** 经本机代理的模型调用（GET /agents/:id/model-usage，m4-spec 9.2 第 6 条）：只在内存里记，平台重启后从零算。 */
export interface ProxyUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

const BUSY: readonly AgentStatus[] = ["starting", "running", "finishing"];

/** 经代理的用量；Codex 不经代理，不查。还在跑的每 30 秒重新拉一次（代理读到用量没有事件）。没有经过代理的为 null。 */
export function useProxyUsage(a: Pick<Agent, "id" | "driver" | "status">): ProxyUsage | null {
  const { api } = useServices();
  const q = useQuery({
    queryKey: ["agentModelUsage", a.id],
    queryFn: () => api.get<{ agentId: string; usage: ProxyUsage | null }>(`/agents/${encodeURIComponent(a.id)}/model-usage`),
    enabled: a.driver !== "codex" && a.driver !== "builtin",
    refetchInterval: BUSY.includes(a.status) ? 30_000 : false,
  });
  return q.data?.usage ?? null;
}

/** 经代理的用量写成一格："12 次 · 入 45.2k · 出 3.1k"；悬停看缓存读写。 */
export function proxyUsageText(u: ProxyUsage): { text: string; title: string } {
  return {
    text: tf.proxyShort(u.requests, formatTokens(u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens), formatTokens(u.outputTokens)),
    title: tf.proxyTitle(u.requests, formatTokens(u.inputTokens), formatTokens(u.cacheReadInputTokens), formatTokens(u.cacheCreationInputTokens), formatTokens(u.outputTokens)),
  };
}

/** 已经跑了多久（运行中的从 runningSince 算），写"14 分钟""2 小时 5 分"。不在运行时返回 null。 */
export function runningFor(a: Agent, now: Date): string | null {
  if (!a.runningSince) return null;
  const min = Math.max(0, Math.floor((now.getTime() - new Date(a.runningSince).getTime()) / 60_000));
  if (Number.isNaN(min)) return null;
  return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}
