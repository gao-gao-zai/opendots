// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 Agent 的详情（m1-spec 4.9、8；样稿 agent.html）：760 宽一栏。
// 顶栏："Agent / 标题"和状态；右边是中性的"停止"（先弹确认框）和"…"菜单（中断这一轮、交给 Dot 接管、归档——归档只在它停下以后出现）。
// 内容：概况卡片（两行：任务单、Dot、工作区；智能体和权限、开始、上下文）、详细信息（收起）、待你处理的请求、
// 按轮次的时间线、待发列表；底部输入框带发送方式。
// 里程碑 4（m4-spec 11.2）：权限那一格前面是外部智能体条目的名字，写实际的档位，降过档的另起一行写请求的是哪一档，
// 联网看 effectiveNetwork；上下文按能力标"约"，不报的、还没有数的不显示；Claude 估算的花费、经本机代理的模型调用
// 收在详细信息里（有了才写）。
// 里程碑 2：没有 Dot 的写"你直接管"，可以"交给 Dot 接管"（m2-spec 6.3）；任何停下的 Agent 都能归档（6.4）。
import { useState } from "react";
import type { Agent, OutboxMessage, SendMode } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMachineNames } from "../../api/machines.ts";
import { useAgent, useDots, useRequests, useWorkOrder, useWorkOrders, useWorkspaces } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { Composer } from "../../components/Composer.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { Drawer, useDrawerStack } from "../../components/Drawer.tsx";
import { Icon } from "../../components/icons.tsx";
import { ConversationLayout, TopbarTitle } from "../../components/Layout.tsx";
import { DotLink } from "../../components/links.tsx";
import { Menu } from "../../components/Menu.tsx";
import type { MenuEntry } from "../../components/Menu.tsx";
import { RequestCard } from "../../components/RequestCard.tsx";
import { CreatedVia } from "../../components/ViaClient.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { agentAcceptsMessages, agentArchiveBlock, agentInterruptible, agentStoppable, archiveNoteShown, archiveResultNote } from "../../lib/status.ts";
import { links } from "../../lib/router.ts";
import type { AgentFilter } from "../../lib/router.ts";
import { agentFacts, label, sendMode, sendModeHint } from "../../i18n/zh.ts";
import { DayTime, DotChip, SumCell } from "../work-orders/WorkOrderBits.tsx";
import { WorkOrderPanel } from "../work-orders/WorkOrderPanel.tsx";
import { AgentPanel } from "./AgentPanel.tsx";
import {
  AgentStatusDot,
  AgentWorkOrder,
  PermissionText,
  WorkspaceName,
  QueuedNextLink,
  claudeCostView,
  queuedNextLink,
  useClaudeAuth,
  hasContextUsage,
  proxyUsageText,
  runningFor,
  statusNote,
  usageText,
  useProxyUsage,
} from "./AgentBits.tsx";
import { handoverAgentProblem, handoverChoices, handoverWorkOrders } from "./handover.ts";
import { AgentTimeline } from "./Timeline.tsx";
import { useFollowEnd } from "./useFollowEnd.ts";
import { HostEnvironment } from "./HostEnvironment.tsx";
import { canReopenHostEnvironment } from "./hostEnvironment.ts";

const MODES: SendMode[] = ["queue", "steer", "interrupt_then_send"];
/** 发送方式按钮上的字（排队写全"排队发送"，和样稿一致）；说明在输入框下面。 */
const MODE_TEXT: Record<SendMode, string> = { queue: "排队发送", steer: sendMode.steer, interrupt_then_send: sendMode.interrupt_then_send };

type Panel = { kind: "wo"; id: string } | { kind: "agent"; id: string };
type DialogKind = "stop" | "archive" | "handover" | null;

/**
 * 概况卡片（样稿 agent.html，两行六格）：任务单、Dot、工作区；智能体和权限并成一格、开始、上下文。
 * 上下文按能力标"约"，不报的、还没有数的（排队、没开始）不显示。任务单点了在右侧抽屉里打开。
 */
function Summary({ a, onOpenWorkOrder }: { a: Agent; onOpenWorkOrder: (id: string) => void }) {
  const ran = runningFor(a, new Date());
  return (
    <dl className="card aw-sum ag-sum">
      <SumCell k="任务单">
        <AgentWorkOrder a={a} onOpen={onOpenWorkOrder} />
      </SumCell>
      <SumCell k="Dot">
        <DotChip dotId={a.dotId} empty="你直接管" />
      </SumCell>
      <SumCell k={a.executionKind === "host" ? "执行目标" : "工作区"}>
        <WorkspaceName workspaceId={a.workspaceId} machineId={a.machineId} />
      </SumCell>
      <SumCell k={agentFacts.runtimeAndLevel}>
        <PermissionText a={a} withRuntime />
      </SumCell>
      <SumCell k="开始">
        <DayTime iso={a.createdAt} />
        {ran && <span className="muted">· 已运行 {ran}</span>}
      </SumCell>
      {/* 外部程序建的单独一格，名字能换行，不和时间挤在一起被截掉（审查 AG-3） */}
      {a.createdViaTokenId && (
        <SumCell k="来历">
          <span className="ag-sum-wrap">
            <CreatedVia tokenId={a.createdViaTokenId} />
          </span>
        </SumCell>
      )}
      {hasContextUsage(a) && (
        <SumCell k="上下文" title="上下文占用">
          <span className="num-tab">{usageText(a)}</span>
        </SumCell>
      )}
    </dl>
  );
}

/** 不常看的信息，收起来。Claude 估算的花费、经本机代理的模型调用也在这里（有了才写）。 */
function AgentMeta({ a }: { a: Agent }) {
  const cost = claudeCostView(a, useClaudeAuth(a));
  const proxy = useProxyUsage(a);
  const px = proxy ? proxyUsageText(proxy) : null;
  return (
    <details className="fold ag-meta">
      <summary>详细信息</summary>
      <div className="fold-body">
        <dl className="kv">
          <dt>编号</dt>
          <dd>
            <code>{a.id}</code>
          </dd>
          <dt>归属</dt>
          <dd>
            {a.dotId ? <DotLink dotId={a.dotId} /> : "你直接管（没有 Dot）"}
            {a.takenOverAt && (
              <span className="muted">
                {" "}
                · <DayTime iso={a.takenOverAt} /> 交给它接管
              </span>
            )}
          </dd>
          <dt>谁建的</dt>
          <dd>{a.createdViaTokenId ? <CreatedVia tokenId={a.createdViaTokenId} /> : a.createdBy === "user" ? "你" : "Dot 派的"}</dd>
          <dt>模型</dt>
          <dd>
            {a.model ?? "默认"}
            {a.reasoningEffort ? ` · ${a.reasoningEffort}` : ""}
          </dd>
          <dt>改动范围</dt>
          <dd>{a.executionKind === "host" ? "不适用（电脑任务）" : a.changeScope?.length ? <code>{a.changeScope.join("  ")}</code> : "没声明"}</dd>
          <dt>进程</dt>
          <dd>
            第 {a.generation} 代，{a.sessionLoaded ? "在运行" : "未加载"}
            {a.turnCount > 0 && ` · ${a.turnCount} 轮`}
          </dd>
          {cost && (
            <>
              <dt>{cost.label}</dt>
              <dd className="num-tab" title={cost.title}>
                {cost.value}
                <span className="muted"> · {cost.note}</span>
              </dd>
            </>
          )}
          {px && (
            <>
              <dt>{agentFacts.proxyLabel}</dt>
              <dd className="num-tab" title={px.title}>
                {px.text}
              </dd>
            </>
          )}
          {a.executionKind !== "host" && <><dt>起点提交</dt>
          <dd>{a.startCommit ? <code>{a.startCommit.slice(0, 12)}</code> : "—"}</dd></>}
          <dt>最近动静</dt>
          <dd>
            <DayTime iso={a.lastActivityAt} />
          </dd>
        </dl>
      </div>
    </details>
  );
}

/** 待发列表、停止时没发出去的消息。 */
function Outbox({ title, messages }: { title: string; messages: OutboxMessage[] }) {
  if (!messages.length) return null;
  return (
    <section className="card ag-outbox" aria-label={title}>
      <h3 className="sec-title">
        {title} <span className="n">{messages.length}</span>
      </h3>
      <ul>
        {messages.map((m) => (
          <li key={m.id}>
            <span className="ag-outbox-mode">{label(sendMode, m.mode)}</span>
            <span className="muted">{m.from === "user" ? "你" : m.from === "dot" ? "Dot" : "平台"}</span>
            <span className="msg-text ag-outbox-text">{m.text}</span>
            <DayTime iso={m.createdAt} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "交给 Dot 接管"（m2-spec 6.3）：选专业 Dot、可选任务单、写一句话；不满足条件的选项灰掉并写原因。 */
function HandoverDialog({ a, open, onClose }: { a: Agent; open: boolean; onClose: () => void }) {
  const dots = useDots();
  const workspaces = useWorkspaces();
  const [dotId, setDotId] = useState("");
  const [workOrderId, setWorkOrderId] = useState("");
  const [note, setNote] = useState("");
  const wos = useWorkOrders({ dotId }, !!dotId);
  const handover = useCommand(
    () => commands.agentHandover(a.id, { dotId, workOrderId: workOrderId || null, note: note.trim() || null }),
    { invalidate: () => [qk.agent(a.id), qk.agents({})], onSuccess: () => onClose() },
  );
  const projectId = workspaces.data?.items.find((w) => w.id === a.workspaceId)?.projectId ?? null;
  const choices = handoverChoices(a, dots.data?.items ?? [], projectId);
  const picked = choices.find((c) => c.dot.id === dotId);
  const orders = dotId ? handoverWorkOrders(dotId, wos.data?.items ?? []) : [];
  const ok = !!picked && picked.problem === null;
  return (
    <ConfirmDialog
      open={open}
      title="交给 Dot 接管"
      confirmLabel="交给它"
      confirmVariant="primary"
      pending={!ok || handover.isPending}
      error={handover.error}
      onConfirm={() => handover.mutate()}
      onCancel={() => {
        handover.reset();
        onClose();
      }}
    >
      <label className="field">
        <span>专业 Dot</span>
        <select
          value={dotId}
          onChange={(e) => {
            setDotId(e.target.value);
            setWorkOrderId("");
          }}
        >
          <option value="">选一个专业 Dot</option>
          {choices.map((c) => (
            <option key={c.dot.id} value={c.dot.id} disabled={c.problem !== null}>
              {c.dot.name}
              {c.problem ? `（${c.problem}）` : ""}
            </option>
          ))}
        </select>
        {choices.length > 0 && choices.every((c) => c.problem !== null) && <small>现在没有能接管它的 Dot：原因写在每个选项后面</small>}
      </label>
      {ok && (
        <label className="field">
          <span>挂到任务单（可选）</span>
          <select value={workOrderId} onChange={(e) => setWorkOrderId(e.target.value)}>
            <option value="">不挂，让 Dot 自己登记</option>
            {orders.map((w) => (
              <option key={w.id} value={w.id}>
                {w.title}
              </option>
            ))}
          </select>
          <small>只列出这个 Dot 进行中、需要补充信息的单。不挂的话，Dot 会用 work_order_open 把它登记进一张你交代的单</small>
        </label>
      )}
      <label className="field">
        <span>给 Dot 的话（可选）</span>
        <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="比如：接着把登录页的测试补完" />
        <small>平台会附上它的标题、简报、状态、执行目标和待处理的请求</small>
      </label>
      <p className="muted small">交出去之后，它的汇报和异常改投给这个 Dot；审批仍然只能你批。</p>
    </ConfirmDialog>
  );
}

/** 发送方式：长得像样稿里的"排队发送 ⌄"按钮，实际是原生下拉框（键盘、读屏都能用）。 */
function ModeSelect({ mode, onChange }: { mode: SendMode; onChange: (m: SendMode) => void }) {
  return (
    <span className="ag-mode">
      <select aria-label="发送方式" value={mode} onChange={(e) => onChange(e.target.value as SendMode)}>
        {MODES.map((m) => (
          <option key={m} value={m}>
            {MODE_TEXT[m]}
          </option>
        ))}
      </select>
      <Icon name="chevDown" size="sm" />
    </span>
  );
}

function DetailView({ a, filter }: { a: Agent; filter: AgentFilter }) {
  const agentId = a.id;
  const managed = useWorkOrder(a.workOrderId).data?.managed;
  const pending = useRequests("pending");
  const machineNames = useMachineNames();
  const [mode, setMode] = useState<SendMode>("queue");
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [archiveNote, setArchiveNote] = useState<string | null>(null);
  const d = useDrawerStack<Panel>();
  // 打开时停在顶上（概况、等你批准的请求）；你翻到底以后，新的时间线条目进来才跟着滚
  const scrollRef = useFollowEnd<HTMLDivElement>();
  const inv = () => [qk.agent(agentId)];
  const send = useCommand((v: { text: string; mode: SendMode }) => commands.agentSend(agentId, v.text, v.mode), { invalidate: inv });
  const interrupt = useCommand(() => commands.agentInterrupt(agentId), { invalidate: inv });
  const stop = useCommand(() => commands.agentStop(agentId, "你在网页上停止"), { invalidate: inv, onSuccess: () => setDialog(null) });
  const reopen = useCommand(() => commands.agentReopen(agentId), { invalidate: inv });
  const archive = useCommand(() => commands.agentArchive(agentId), {
    invalidate: inv,
    onSuccess: (res) => {
      setArchiveNote(archiveResultNote(res.result));
      setDialog(null);
    },
  });
  const busy = interrupt.isPending || stop.isPending || reopen.isPending || archive.isPending;

  const requests = (pending.data?.items ?? []).filter((r) => r.agentId === agentId);
  const note = statusNote(a, machineNames);
  const blocked = managed ? "受管 Agent 不能直接续办，请回任务详情修订" : a.executionKind === "host" && a.hostEnvironment && ["cleaned", "missing", "cleaning"].includes(a.hostEnvironment.state)
    ? "工作环境不可用，请等清理完成或重新打开后再发消息"
    : agentAcceptsMessages(a.status) ? null : a.status === "archived" ? "已归档，重新打开后才能发消息" : "正在停止，不能发消息";
  const archiveBlock = agentArchiveBlock(a);
  // 停止超时的也能归档：平台再结束一次进程，停下后自动归档（core 的 agent.archive 返回 status=stopping）。
  const archiveText =
    a.status === "stopping"
      ? "停止已经超时：归档后平台再结束一次进程，停下后自动归档。"
      : a.dotId
        ? "归档后会告诉它的 Dot；之后可以重新打开。"
        : a.executionKind === "host" ? "归档后保留工作文件；之后可以重新打开。工作文件需单独清理。" : "归档后不再占工作区；之后可以重新打开。";

  const menu: MenuEntry[] = [
    agentInterruptible(a.status) && {
      label: "中断这一轮",
      icon: "pause",
      disabled: busy || a.interruptRequested,
      title: a.interruptRequested
        ? "已要求中断"
        : `中断这一轮，Agent 回到空闲${a.capabilities.turns.interruptStopsCommands ? "" : `；${agentFacts.interruptMayNotStop}`}`,
      onSelect: () => interrupt.mutate(),
    },
    !managed && handoverAgentProblem(a) === null && { label: "交给 Dot 接管", icon: "arrowRight", onSelect: () => setDialog("handover") },
    // 归档只在它停下以后出现（还在跑的先停止）
    archiveBlock === null && { label: "归档", icon: "folder", disabled: busy, title: archiveText, onSelect: () => setDialog("archive") },
  ];
  const hasMenu = menu.some(Boolean);

  const drawer = (
    <Drawer open={d.isOpen} onClose={d.close} onBack={d.canBack ? d.back : undefined}>
      {d.top?.kind === "wo" && <WorkOrderPanel key={d.top.id} workOrderId={d.top.id} onOpenAgent={(id) => d.push({ kind: "agent", id })} />}
      {d.top?.kind === "agent" && <AgentPanel key={d.top.id} agentId={d.top.id} onOpenWorkOrder={(id) => d.push({ kind: "wo", id })} />}
    </Drawer>
  );

  return (
    <ConversationLayout
      variant="page"
      scrollRef={scrollRef}
      title={
        <TopbarTitle crumb={{ href: links.agents(filter), label: "Agent" }} status={<AgentStatusDot a={a} />}>
          {a.title}
        </TopbarTitle>
      }
      actions={
        <>
          {!managed && (a.status === "archived" || canReopenHostEnvironment(a)) && (
            <Button disabled={busy || a.hostEnvironment?.state === "cleaning"} onClick={() => reopen.mutate()}>
              {canReopenHostEnvironment(a) ? "新环境重新打开" : "重新打开"}
            </Button>
          )}
          {agentStoppable(a.status) && (
            <Button icon="stop" disabled={busy} title="停止这个 Agent（会先弹出确认）" onClick={() => setDialog("stop")}>
              停止
            </Button>
          )}
          {hasMenu && <Menu label="更多操作" items={menu} />}
        </>
      }
      drawer={drawer}
      composer={
        <Composer
          placeholder={`给 ${a.title} 发消息`}
          disabledReason={blocked}
          onSend={(text) => send.mutateAsync({ text, mode })}
          pending={send.isPending}
          error={send.error}
          // 不能发消息时（已归档、正在停止）发送方式和它的说明都用不上，不画，原因写在输入框里；
          // 说明那一行留成空白，输入框和别的页一样高、不跳
          hint={blocked ? "\u00a0" : `${sendMode[mode]}：${sendModeHint[mode]}`}
          controls={blocked ? undefined : <ModeSelect mode={mode} onChange={setMode} />}
        />
      }
    >
      <div className="ag-detail">
        {managed && a.workOrderId && <div className="notice info"><a href={links.workOrder(a.workOrderId)}>返回受管任务 · 第 {managed.revision} 版</a></div>}
        {note && (
          <div className={`notice${a.status === "failed" ? " danger" : a.status === "stopped" ? " info" : ""}`}>
            {note}
            {queuedNextLink(a) && <> <QueuedNextLink a={a} /></>}
          </div>
        )}
        {/* 只在还在停下时显示：归档以后又重新打开，这句就过时了。 */}
        {archiveNoteShown(archiveNote, a.status) && <div className="notice info">{archiveNote}</div>}
        {(interrupt.error || reopen.error) && <ErrorBox error={interrupt.error ?? reopen.error} />}
        <Summary a={a} onOpenWorkOrder={(id) => d.open({ kind: "wo", id })} />
        <AgentMeta a={a} />
        {a.executionKind === "host" && <HostEnvironment a={a} />}
        {requests.length > 0 && (
          <div className="ag-requests">
            {requests.map((r) => (
              <div key={r.id} id={`ag-req-${r.id}`}>
                <RequestCard request={r} />
              </div>
            ))}
          </div>
        )}
        <AgentTimeline agentId={agentId} brief={a.brief} createdAt={a.createdAt} pendingRequestIds={requests.map((r) => r.id)} executionKind={a.executionKind} />
        <Outbox title="待发列表：还没发出去的消息" messages={a.outbox} />
        {a.stopping && <Outbox title="停止时没发出去的消息" messages={a.stopping.droppedMessages} />}
      </div>

      <ConfirmDialog
        open={dialog === "stop"}
        title={`停止「${a.title}」？`}
        confirmLabel="停止"
        pending={stop.isPending}
        error={stop.error}
        onConfirm={() => stop.mutate()}
        onCancel={() => {
          stop.reset();
          setDialog(null);
        }}
      >
        <p>会结束它的进程，这一轮做到一半的也停下；还没发出去的消息不再发。停下后可以归档。</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={dialog === "archive"}
        title={`归档「${a.title}」？`}
        confirmLabel={a.dotId ? "归档（会告诉 Dot）" : "归档"}
        confirmVariant="primary"
        pending={archive.isPending}
        error={archive.error}
        onConfirm={() => archive.mutate()}
        onCancel={() => {
          archive.reset();
          setDialog(null);
        }}
      >
        <p>{archiveText}</p>
      </ConfirmDialog>
      {!managed && handoverAgentProblem(a) === null && <HandoverDialog a={a} open={dialog === "handover"} onClose={() => setDialog(null)} />}
    </ConversationLayout>
  );
}

export function AgentDetail({ agentId, filter = {} }: { agentId: string; filter?: AgentFilter }) {
  const agent = useAgent(agentId);
  if (agent.data) return <DetailView a={agent.data} filter={filter} />;
  return (
    <ConversationLayout variant="page" title={<TopbarTitle crumb={{ href: links.agents(filter), label: "Agent" }}>{""}</TopbarTitle>}>
      {agent.isPending ? <Loading /> : <ErrorBox error={agent.error} />}
    </ConversationLayout>
  );
}
