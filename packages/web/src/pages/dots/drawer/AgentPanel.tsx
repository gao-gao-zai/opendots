// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一个 Agent（设计稿 dot.html 的 ag-impl）：最上面一行状态（有等你处理的请求时写"● 等你批准一条命令"，
// 旁边"去处理"滚到对话里的那张卡；卡不在这一页时去 Agent 页），然后是任务单、Dot、工作区（名字，悬停看目录）、
// 权限、模型、最近活动；停下、失败的原因；最近的动作；用量；任务简报。底下是"打开完整时间线"（Agent 详情页）。
// 审批卡本身不放进 400px 的抽屉：命令会被挤断，按钮也和对话里的那张重复。
import type { MouseEvent, ReactNode } from "react";
import type { Item, Request } from "@opendots/contracts";
import { flattenPages, useAgent, useAgentItems, useDots, useRequests } from "../../../api/queries.ts";
import { DrawerPanel, DrawerSection } from "../../../components/Drawer.tsx";
import { KeyValue } from "../../../components/Layout.tsx";
import { DotLink } from "../../../components/links.tsx";
import { requestDomId, requestSummary } from "../../../components/RequestCard.tsx";
import { Avatar, StatusDot } from "../../../components/Status.tsx";
import { ErrorBox, Fold, Loading } from "../../../components/ui.tsx";
import { agentStatus, label, queuedReason } from "../../../i18n/zh.ts";
import { links, navigate } from "../../../lib/router.ts";
import { toolCallName } from "../../../lib/timeline.ts";
import { PermissionText, WorkspaceName } from "../../agents/AgentBits.tsx";
import { friendlyTime } from "../time.ts";
import { numLabel, useWorkOrderIndex } from "./workOrderIndex.ts";

function tokens(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : n.toLocaleString("zh-CN");
}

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
 * "去处理"：对话里有这张卡就滚过去（卡片闪一下框），没有就去 Agent 页（那里也有这张卡）。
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

export function AgentPanel({ agentId, onReveal }: { agentId: string; onReveal?: () => void }) {
  const agent = useAgent(agentId);
  const idx = useWorkOrderIndex();
  const dots = useDots();
  const requests = useRequests("pending");
  const footer = (
    <a className="link cv-foot-link" href={links.agent(agentId)}>
      打开完整时间线
    </a>
  );
  const a = agent.data;
  if (!a) {
    return (
      <DrawerPanel kicker="Agent" title="Agent" footer={footer}>
        {agent.error ? <ErrorBox error={agent.error} /> : <Loading />}
      </DrawerPanel>
    );
  }
  const dotName = dots.data?.items.find((d) => d.id === a.dotId)?.name;
  const mine = (requests.data?.items ?? []).filter((r) => r.agentId === a.id).sort((x, y) => x.createdAt.localeCompare(y.createdAt));
  const first = mine[0];
  const wo = a.workOrderId ? idx.byId.get(a.workOrderId) : undefined;
  const usage = a.usage;
  const agentState = label(agentStatus, a.status);
  // 有等你处理的请求时，状态行就写在等你什么（"等待回复"说的是同一件事，放进悬停提示）
  const status: ReactNode = first ? (
    <>
      <StatusDot kind="wait" label={requestSummary(first)} title={`Agent 的状态：${agentState}`} />
      {mine.length > 1 && <span className="muted">还有 {mine.length - 1} 条</span>}
      <GoToRequest r={first} agentId={a.id} onReveal={onReveal} />
    </>
  ) : (
    <>
      <StatusDot status={a.status} label={agentState} />
      {a.status === "queued" && a.queuedReason && <span className="muted">{label(queuedReason, a.queuedReason)}</span>}
    </>
  );
  return (
    <DrawerPanel kicker="Agent" title={a.title} footer={footer}>
      <DrawerSection>
        <div className="cv-agent-st">{status}</div>
        <div className="cv-wo-kv">
          <KeyValue
            items={[
              a.workOrderId
                ? [
                    "任务单",
                    <a className="link" href={links.workOrder(a.workOrderId)}>
                      {numLabel(idx.numberOf(a.workOrderId))} {wo?.title ?? "任务单"}
                    </a>,
                  ]
                : ["任务单", <span className="muted">没有挂在任务单上</span>],
              a.dotId
                ? [
                    "Dot",
                    <>
                      {dotName && <Avatar name={dotName} />}
                      <DotLink dotId={a.dotId} />
                    </>,
                  ]
                : ["Dot", <span className="muted">还没交给 Dot</span>],
              ["工作区", <WorkspaceName workspaceId={a.workspaceId} />],
              ["权限", <PermissionText a={a} />],
              a.model ? ["模型", `${a.model}${a.reasoningEffort ? ` · ${a.reasoningEffort}` : ""}`] : null,
              ["轮次", `${a.turnCount} 轮`],
              ["最近活动", friendlyTime(a.lastActivityAt ?? a.updatedAt)],
              ["创建", `${friendlyTime(a.createdAt)} · ${a.createdBy === "user" ? "你建的" : "Dot 派的"}`],
            ]}
          />
        </div>
        {a.failReason && <div className="notice danger cv-wo-note">失败的原因：{a.failReason}</div>}
        {a.stopReason && <div className="notice info cv-wo-note">停下的原因：{a.stopReason}</div>}
      </DrawerSection>
      <RecentActions agentId={a.id} pending={mine} />
      {usage && (
        <DrawerSection title="用量">
          <div className="stats">
            <div className="stat" title={usage.isEstimate ? "平台估的" : undefined}>
              <div className="k">上下文</div>
              <div className="v">
                {tokens(usage.contextTokens)}
                {usage.window ? <small>/ {tokens(usage.window)}</small> : null}
              </div>
            </div>
            <div className="stat">
              <div className="k">累计 token</div>
              <div className="v">{tokens(usage.totalTokens)}</div>
            </div>
          </div>
        </DrawerSection>
      )}
      {a.brief && (
        <DrawerSection>
          <Fold summary={<span>任务简报</span>}>
            <div className="msg-text">{a.brief}</div>
          </Fold>
        </DrawerSection>
      )}
    </DrawerPanel>
  );
}
