// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 Agent 的详情：状态和操作、待你处理的请求、时间线、待发列表、输入框（m1-spec 4.9、8）。
// 里程碑 2：没有 Dot 的写"你直接管"，可以"交给 Dot 接管"（m2-spec 6.3）；任何 Agent 都能归档（6.4）。
import { useState } from "react";
import type { Agent, OutboxMessage, SendMode } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useAgent, useDots, useRequests, useWorkOrders, useWorkspaces } from "../../api/queries.ts";
import { Composer } from "../../components/Composer.tsx";
import { DotLink, WorkOrderLink } from "../../components/links.tsx";
import { RequestCard } from "../../components/RequestCard.tsx";
import { ConfirmButton, ErrorBox, Fold, Id, Loading, StatusBadge, Time } from "../../components/ui.tsx";
import { formatTokens } from "../../lib/format.ts";
import { agentAcceptsMessages, agentArchiveBlock, agentInterruptible, agentStoppable, archiveNoteShown, archiveResultNote, isUntrackedAgent } from "../../lib/status.ts";
import { useStickToBottom } from "../../lib/useStickToBottom.ts";
import { agentStatus, label, preset, queuedReason, sendMode, sendModeHint } from "../../i18n/zh.ts";
import { handoverAgentProblem, handoverChoices, handoverWorkOrders } from "./handover.ts";
import { AgentTimeline } from "./Timeline.tsx";

const MODES: SendMode[] = ["queue", "steer", "interrupt_then_send"];

/** 状态旁边的一句说明：为什么在排队、为什么停了、什么时候恢复。 */
function statusNote(a: Agent): string | null {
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

function AgentActions({ a }: { a: Agent }) {
  const inv = () => [qk.agent(a.id)];
  const interrupt = useCommand(() => commands.agentInterrupt(a.id), { invalidate: inv });
  const stop = useCommand(() => commands.agentStop(a.id, "你在网页上停止"), { invalidate: inv });
  const reopen = useCommand(() => commands.agentReopen(a.id), { invalidate: inv });
  const [archiveNote, setArchiveNote] = useState<string | null>(null);
  const archive = useCommand(() => commands.agentArchive(a.id), { invalidate: inv, onSuccess: (res) => setArchiveNote(archiveResultNote(res.result)) });
  const busy = interrupt.isPending || stop.isPending || reopen.isPending || archive.isPending;
  const archiveBlock = agentArchiveBlock(a);
  // 停止超时的也能归档：平台再结束一次进程，停下后自动归档（core 的 agent.archive 返回 status=stopping）。
  const archiveTitle =
    archiveBlock ??
    (a.status === "stopping"
      ? "停止已经超时：归档后平台再结束一次进程，停下后自动归档"
      : a.dotId
        ? "归档后会告诉它的 Dot"
        : "归档后不再占工作区；可以重新打开");
  return (
    <>
      {agentInterruptible(a.status) && (
        <button type="button" disabled={busy || a.interruptRequested} onClick={() => interrupt.mutate()} title="中断这一轮，Agent 回到空闲">
          中断
        </button>
      )}
      {agentStoppable(a.status) && (
        <ConfirmButton disabled={busy} confirmText="确认停止" onConfirm={() => stop.mutate()}>
          停止
        </ConfirmButton>
      )}
      {a.status !== "archived" && (
        <span title={archiveTitle}>
          <ConfirmButton
            disabled={busy || archiveBlock !== null}
            confirmText={a.dotId ? "确认归档（会告诉 Dot）" : "确认归档"}
            onConfirm={() => archive.mutate()}
          >
            归档
          </ConfirmButton>
        </span>
      )}
      {a.status === "archived" && (
        <button type="button" disabled={busy} onClick={() => reopen.mutate()}>
          重新打开
        </button>
      )}
      {/* 只在还在停下时显示：归档以后又重新打开，这句就过时了。 */}
      {archiveNoteShown(archiveNote, a.status) && <span className="muted small">{archiveNote}</span>}
      {(interrupt.error || stop.error || reopen.error || archive.error) && (
        <ErrorBox error={interrupt.error ?? stop.error ?? reopen.error ?? archive.error} />
      )}
    </>
  );
}

function Outbox({ title, messages }: { title: string; messages: OutboxMessage[] }) {
  if (!messages.length) return null;
  return (
    <div style={{ padding: "6px 12px", borderTop: "1px solid var(--border)", background: "var(--panel-2)" }}>
      <div className="small muted" style={{ marginBottom: 4 }}>
        {title}（{messages.length}）
      </div>
      {messages.map((m) => (
        <div key={m.id} className="small" style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
          <span className="tag">{label(sendMode, m.mode)}</span>
          <span className="muted">{m.from === "user" ? "你" : m.from === "dot" ? "Dot" : "平台"}</span>
          <span className="msg-text" style={{ flex: 1, minWidth: 0 }}>
            {m.text}
          </span>
          <Time iso={m.createdAt} />
        </div>
      ))}
    </div>
  );
}

function AgentMeta({ a }: { a: Agent }) {
  return (
    <Fold summary="详细信息">
      <dl className="kv">
        <dt>编号</dt>
        <dd><code>{a.id}</code></dd>
        <dt>归属</dt>
        <dd>
          {a.dotId ? <DotLink dotId={a.dotId} /> : "你直接管（没有 Dot）"}
          {a.takenOverAt && (
            <span className="muted small">
              {" "}
              · <Time iso={a.takenOverAt} /> 交给它接管
            </span>
          )}
        </dd>
        <dt>谁建的</dt>
        <dd>{a.createdBy === "user" ? "你" : "Dot 派的"}</dd>
        <dt>任务单</dt>
        <dd>
          {/* "未挂任务单"只指交接过来、还没登记进任务单的（isUntrackedAgent）；Dot 没挂单就派的写中性的"没有任务单"。 */}
          {a.workOrderId ? <WorkOrderLink workOrderId={a.workOrderId} /> : isUntrackedAgent(a) ? <span className="tag">未挂任务单</span> : a.dotId ? "没有任务单" : "—"}
        </dd>
        <dt>工作区</dt>
        <dd><Id id={a.workspaceId} /></dd>
        <dt>权限</dt>
        <dd>
          {label(preset, a.preset)}
          {a.network ? "，联网" : "，不联网"}
          {a.allowSharedWrite ? "，允许和其他可写 Agent 共用工作区" : ""}
        </dd>
        <dt>模型</dt>
        <dd>{a.model ?? "默认"}{a.reasoningEffort ? ` · ${a.reasoningEffort}` : ""}</dd>
        <dt>改动范围</dt>
        <dd>{a.changeScope?.length ? <code>{a.changeScope.join("  ")}</code> : "没声明"}</dd>
        <dt>上下文</dt>
        <dd>
          {a.usage ? `${formatTokens(a.usage.contextTokens)}${a.usage.window ? ` / ${formatTokens(a.usage.window)}` : ""}${a.usage.isEstimate ? "（估算）" : ""}` : "—"}
        </dd>
        <dt>进程</dt>
        <dd>第 {a.generation} 代，{a.sessionLoaded ? "在运行" : "未加载"}</dd>
        <dt>起点提交</dt>
        <dd>{a.startCommit ? <code>{a.startCommit.slice(0, 12)}</code> : "—"}</dd>
        <dt>最近动静</dt>
        <dd><Time iso={a.lastActivityAt} /></dd>
      </dl>
    </Fold>
  );
}

/** "交给 Dot 接管"（m2-spec 6.3）：选专业 Dot、可选任务单、写一句话；不满足条件的选项灰掉并写原因。 */
function Handover({ a }: { a: Agent }) {
  const dots = useDots();
  const workspaces = useWorkspaces();
  const [dotId, setDotId] = useState("");
  const [workOrderId, setWorkOrderId] = useState("");
  const [note, setNote] = useState("");
  const wos = useWorkOrders({ dotId }, !!dotId);
  const handover = useCommand(
    () => commands.agentHandover(a.id, { dotId, workOrderId: workOrderId || null, note: note.trim() || null }),
    { invalidate: () => [qk.agent(a.id), qk.agents({})] },
  );
  const projectId = workspaces.data?.items.find((w) => w.id === a.workspaceId)?.projectId ?? null;
  const choices = handoverChoices(a, dots.data?.items ?? [], projectId);
  const picked = choices.find((c) => c.dot.id === dotId);
  const orders = dotId ? handoverWorkOrders(dotId, wos.data?.items ?? []) : [];
  const ok = !!picked && picked.problem === null;
  return (
    <Fold summary="交给 Dot 接管">
      <div className="form">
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
          <small>平台会附上它的标题、简报、状态、工作区和待处理的请求</small>
        </label>
        <div className="actions-row">
          <button type="button" className="primary" disabled={!ok || handover.isPending} onClick={() => handover.mutate()}>
            交给它
          </button>
          <span className="muted small">交出去之后，它的汇报和异常改投给这个 Dot；审批仍然只能你批</span>
        </div>
        <ErrorBox error={handover.error} />
      </div>
    </Fold>
  );
}

export function AgentDetail({ agentId }: { agentId: string }) {
  const agent = useAgent(agentId);
  const pending = useRequests("pending");
  const [mode, setMode] = useState<SendMode>("queue");
  const send = useCommand((v: { text: string; mode: SendMode }) => commands.agentSend(agentId, v.text, v.mode), {
    invalidate: () => [qk.agent(agentId)],
  });
  const ref = useStickToBottom<HTMLDivElement>();

  if (agent.isPending) return <section className="column center"><Loading /></section>;
  if (agent.error) return <section className="column center" style={{ padding: 16 }}><ErrorBox error={agent.error} /></section>;
  const a = agent.data;
  const requests = (pending.data?.items ?? []).filter((r) => r.agentId === agentId);
  const note = statusNote(a);
  const blocked = agentAcceptsMessages(a.status) ? null : a.status === "archived" ? "已归档，重新打开后才能发消息" : "正在停止，不能发消息";

  return (
    <section className="column center">
      <div className="column-head" style={{ flexWrap: "wrap" }}>
        <h1 style={{ minWidth: 0 }}>{a.title}</h1>
        <StatusBadge status={a.status} text={label(agentStatus, a.status)} />
        {note && <span className="muted small">{note}</span>}
        {a.preset === "full_access" && <span className="tag danger">完全访问</span>}
        {a.network && <span className="tag danger">联网</span>}
        {a.dotId === null && <span className="tag">你直接管</span>}
        <span className="spacer" />
        <AgentActions a={a} />
      </div>
      <div className="stream" ref={ref}>
        <div style={{ display: "grid", gap: 6, marginBottom: 12 }}>
          <AgentMeta a={a} />
          {handoverAgentProblem(a) === null && <Handover a={a} />}
          <Fold summary="任务简报">
            <div className="msg-text">{a.brief}</div>
          </Fold>
          {requests.map((r) => (
            <RequestCard key={r.id} request={r} />
          ))}
        </div>
        <AgentTimeline agentId={agentId} />
      </div>
      <Outbox title="待发列表：还没发出去的消息" messages={a.outbox} />
      {a.stopping && <Outbox title="停止时没发出去的消息" messages={a.stopping.droppedMessages} />}
      <Composer
        placeholder={`给 ${a.title} 发消息`}
        disabledReason={blocked}
        onSend={(text) => send.mutateAsync({ text, mode })}
        pending={send.isPending}
        error={send.error}
        hint={sendModeHint[mode]}
        controls={
          <span className="segmented" role="radiogroup" aria-label="发送方式">
            {MODES.map((m) => (
              <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? "on" : undefined} onClick={() => setMode(m)}>
                {sendMode[m]}
              </button>
            ))}
          </span>
        }
      />
    </section>
  );
}
