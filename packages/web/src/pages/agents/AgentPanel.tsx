// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一个 Agent（样稿 dot-drawer.html、work-orders.html 的 Agent 面板）：最上面一行状态（有等你处理的请求时写
// "● 等你批准一条命令"，旁边"去处理"滚到对话里的那张卡；卡不在这一页时去 Agent 页），然后是任务单 / Dot / 工作区（名字，
// 悬停看目录）/ 智能体 / 权限 / 最近活动、最近的动作、最近一次汇报的摘要、用量；底部"打开完整时间线"。
// 里程碑 4（m4-spec 11.2）：智能体是外部智能体条目的名字；权限写实际的档位，降过档的另起一行写请求的是哪一档；
// 用量是几行普通的"名字 值"：上下文按能力标"约"或不写，Claude 的多一行花费，经本机代理的多一行模型调用；一轮都没跑的不画。
// 审批卡本身不放进 400px 的抽屉：命令会被挤断，按钮也和对话里的那张重复。
// 任务单列表、Agent 页、Dot 页的抽屉都用这一个：
//   <AgentPanel agentId={id} onOpenWorkOrder={(id) => d.push({ kind: "wo", id })} />
import type { MouseEvent, ReactNode } from "react";
import type { Agent, Item, Request } from "@opendots/contracts";
import { useMachineNames } from "../../api/machines.ts";
import { flattenPages, useAgent, useAgentItems, useAgentTurns, useRequests } from "../../api/queries.ts";
import { DrawerPanel, DrawerSection } from "../../components/Drawer.tsx";
import { KeyValue } from "../../components/Layout.tsx";
import { requestDomId, requestSummary } from "../../components/RequestCard.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { CreatedVia } from "../../components/ViaClient.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { agentFacts, agentStatus, label, reportStatus } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import { toolCallName } from "../../lib/timeline.ts";
import { SPEND_INCOMPLETE_TEXT, spendIncomplete, spendText, spendTitle } from "../dots/spend.ts";
import { friendlyTime } from "../dots/time.ts";
import { DayTime, DotChip } from "../work-orders/WorkOrderBits.tsx";
import {
  AgentStatusDot,
  AgentWorkOrder,
  PermissionText,
  RuntimeName,
  WorkspaceName,
  QueuedNextLink,
  claudeCostView,
  useClaudeAuth,
  hasContextUsage,
  proxyUsageText,
  statusNote,
  usageText,
  useProxyUsage,
} from "./AgentBits.tsx";
import { hostEnvironmentLabel } from "./hostEnvironment.ts";

function short(s: string | null | undefined, n = 48): string {
  const one = (s ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

/** 时间线里的一条写成一句话（最近的动作）。推理不列（太碎）。 */
export function itemLine(it: Item, pendingRequestIds: ReadonlySet<string>): string | null {
  switch (it.type) {
    case "user_message":
      return `收到消息：${short(it.text)}`;
    case "assistant_message":
      return `回复：${short(it.text)}`;
    case "reasoning":
      return null;
    case "command": {
      const cmd = short(it.command, 40);
      if (it.status === "in_progress") return `在跑 ${cmd}`;
      if (it.status === "declined") return `命令被拒绝：${cmd}`;
      if (it.status === "failed" || (it.exitCode !== null && it.exitCode !== 0)) return `命令失败${it.exitCode !== null ? `（退出码 ${it.exitCode}）` : ""}：${cmd}`;
      return `跑了 ${cmd}`;
    }
    case "file_change": {
      const files = it.files ?? [];
      if (files.length === 1) return `改了 1 个文件：${files[0]!.path}`;
      return `改了 ${files.length} 个文件`;
    }
    case "approval_request":
      return it.requestId && pendingRequestIds.has(it.requestId) ? "请求批准，等你处理" : "请求批准";
    case "question":
      return `提问：${short(it.text)}`;
    case "compaction":
      return "压缩了上下文";
    case "error":
      return `出错：${short(it.text)}`;
    case "notice":
      return short(it.text) || "说明";
    case "tool_call":
      return `调用 ${toolCallName(it.tool)?.name ?? "工具"}`;
  }
}

/** 等你处理的请求在"最近的动作"里怎么写："请求批准一条命令，等你处理"。 */
function requestLine(r: Request): string {
  if (r.kind === "agent_question" || r.kind === "dot_question") return "提了一个问题，等你回答";
  return `请求${requestSummary(r).replace(/^等你/, "")}，等你处理`;
}

/** 最近的五个动作（新的在上），时间在右边。还没处理的请求也算一条（它不在时间线的条目里）。 */
function RecentActions({ agentId, pending }: { agentId: string; pending: readonly Request[] }) {
  const items = useAgentItems(agentId);
  const pendingIds = new Set(pending.map((r) => r.id));
  const lines = [
    ...pending.map((r) => ({ key: r.id, at: r.createdAt, text: requestLine(r) })),
    ...flattenPages(items.data)
      .filter((it) => !(it.type === "approval_request" && it.requestId && pendingIds.has(it.requestId)))
      .map((it) => ({ key: it.id, at: it.updatedAt, text: itemLine(it, pendingIds) })),
  ]
    .filter((x): x is { key: string; at: string; text: string } => !!x.text)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 5);
  if (items.error) return null;
  return (
    <DrawerSection title="最近的动作">
      {lines.length ? (
        <ul className="cv-activity">
          {lines.map((x) => (
            <li key={x.key}>
              <span className="what" title={x.text}>
                {x.text}
              </span>
              <span className="time">{friendlyTime(x.at)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="cv-hint">{items.data ? "还没有动作" : "…"}</p>
      )}
    </DrawerSection>
  );
}

/**
 * "去处理"：这一页上有这张卡（对话里、Agent 页上）就滚过去（卡片闪一下框），没有就去 Agent 页（那里也有这张卡）。
 * 中键、Ctrl+点击照旧在新标签页打开 Agent 页。onReveal：滚过去之后调用（窄屏时 DotView 借它收起浮着的抽屉）。
 */
function GoToRequest({ r, agentId, onReveal }: { r: Request; agentId: string; onReveal?: () => void }) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    const card = document.getElementById(requestDomId(r.id));
    if (!card) {
      navigate(links.agent(agentId));
      return;
    }
    card.scrollIntoView({ block: "center", behavior: "smooth" });
    card.classList.add("is-flash");
    window.setTimeout(() => card.classList.remove("is-flash"), 1200);
    onReveal?.();
  };
  const question = r.kind === "agent_question" || r.kind === "dot_question";
  return (
    <a className="link" href={links.agent(agentId)} onClick={onClick}>
      {question ? "去回答" : "去处理"}
    </a>
  );
}

function LastReport({ agentId }: { agentId: string }) {
  const turns = useAgentTurns(agentId);
  const last = [...(turns.data?.items ?? [])].sort((a, b) => b.ordinal - a.ordinal).find((t) => t.report);
  if (!last?.report) return null;
  return (
    <DrawerSection title={`汇报摘要 · ${label(reportStatus, last.report.status)}`}>
      <p className="wo-desc msg-text">{last.report.summary}</p>
    </DrawerSection>
  );
}

/**
 * 用量：几行普通的"名字 值"（和上面任务单、Dot、工作区那一块一样，不画格子）：上下文（按能力标"约"，不报的、还没有数的不写）、
 * 轮次；Claude 的加上花费（悬停说明是 Claude 估算的），经代理的加上模型调用。一轮都还没跑的整块不画。
 */
function Usage({ a }: { a: Agent }) {
  const cost = claudeCostView(a, useClaudeAuth(a));
  const proxy = useProxyUsage(a);
  const px = proxy ? proxyUsageText(proxy) : null;
  // 最近一轮记过的花费（m5-spec 6.2）：每一轮的在完整时间线上；网页不自己加总（不变量 17）
  const turns = useAgentTurns(a.id);
  const spent = [...(turns.data?.items ?? [])].sort((x, y) => y.ordinal - x.ordinal).find((t) => t.spend);
  if (a.turnCount === 0 && !hasContextUsage(a) && !cost && !px && !spent) return null;
  return (
    <DrawerSection title="用量">
      <div className="wo-head-kv ag-usage">
        <KeyValue
          items={[
            hasContextUsage(a) && ["上下文", <span key="c" className="num-tab">{usageText(a)}</span>],
            ["轮次", `${a.turnCount} 轮`],
            !!cost && [
              cost.label,
              <span key="cost" className="num-tab" title={cost.title}>
                {cost.value}
                <span className="muted"> · {cost.note}</span>
              </span>,
            ],
            px && [
              agentFacts.proxyLabel,
              <span key="px" className="num-tab" title={px.title}>
                {px.text}
              </span>,
            ],
            !!spent?.spend && [
              spent.status === "running" ? "这一轮花费" : "最近一轮花费",
              <span key="sp" className="num-tab" title={spendTitle(spent.spend)}>
                {spendText(spent.spend)}
                {spendIncomplete(spent) && <span className="ag-fail"> · {SPEND_INCOMPLETE_TEXT}</span>}
              </span>,
            ],
          ]}
        />
      </div>
    </DrawerSection>
  );
}

export function AgentPanel({
  agentId,
  onOpenWorkOrder,
  onReveal,
}: {
  agentId: string;
  onOpenWorkOrder?: (workOrderId: string) => void;
  /** "去处理"滚到这一页上的请求卡之后调用。 */
  onReveal?: () => void;
}) {
  const q = useAgent(agentId);
  const machineNames = useMachineNames();
  const requests = useRequests("pending");
  const a = q.data;
  const mine = (requests.data?.items ?? []).filter((r) => r.agentId === agentId).sort((x, y) => x.createdAt.localeCompare(y.createdAt));
  const first = mine[0];
  // 有等你处理的请求时，状态行就写在等你什么（Agent 自己的状态放进悬停提示）；没有时照 Agent 的状态写
  const status: ReactNode = !a ? null : first ? (
    <>
      <StatusDot kind="wait" label={requestSummary(first)} title={`Agent 状态：${label(agentStatus, a.status)}`} />
      {mine.length > 1 && <span className="muted small">还有 {mine.length - 1} 条</span>}
      <GoToRequest r={first} agentId={a.id} onReveal={onReveal} />
    </>
  ) : (
    <>
      <AgentStatusDot a={a} />
      {statusNote(a, machineNames) && <span className="muted small">{statusNote(a, machineNames)}</span>}
      <QueuedNextLink a={a} />
    </>
  );
  return (
    <DrawerPanel kicker="Agent" title={a?.title} footer={<a className="link" href={links.agent(agentId)}>打开完整时间线</a>}>
      {q.isPending ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        a && (
          <>
            <section className="drawer-sec">
              <div className="ag-panel-status">{status}</div>
              <div className="wo-head-kv">
                <KeyValue
                  items={[
                    ["任务单", <AgentWorkOrder key="w" a={a} onOpen={onOpenWorkOrder} />],
                    ["Dot", <DotChip key="d" dotId={a.dotId} empty="你直接管" />],
                    [a.executionKind === "host" ? "执行目标" : "工作区", <WorkspaceName key="ws" workspaceId={a.workspaceId} machineId={a.machineId} />],
                    a.executionKind === "host" && !!a.hostEnvironment && ["工作环境", hostEnvironmentLabel(a.hostEnvironment.state)],
                    ["智能体", <RuntimeName key="rt" runtimeId={a.runtimeId} />],
                    ["权限", <PermissionText key="p" a={a} />],
                    ["最近活动", <DayTime key="t" iso={a.lastActivityAt ?? a.updatedAt} />],
                    !!a.createdViaTokenId && ["来历", <CreatedVia key="via" tokenId={a.createdViaTokenId} />],
                  ]}
                />
              </div>
            </section>
            <RecentActions agentId={a.id} pending={mine} />
            <LastReport agentId={agentId} />
            <Usage a={a} />
          </>
        )
      )}
    </DrawerPanel>
  );
}
