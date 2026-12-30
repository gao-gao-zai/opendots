// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 的生命周期：开新一轮、收尾流程（4.8）、停止（4.5）、进程退出、归档（2.3）。
import { workflowTurnStarted, workflowTurnFinished } from "./workflow-state.ts";
import type { Agent, AgentTurn, EffectRecord, OutboxMessage, Report, TurnEndKind } from "@opendots/contracts";
import { AGENT_MCP_SERVER_NAME, selectChecks, WORK_ORDER_OPEN } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { relocationNote } from "./data-dir.ts";
import { noteTurnOutcome, settleReportStreak } from "../patrol.ts";
import {
  agentAttrs,
  clip,
  deliver,
  deliverToAgentDot,
  ensureAccount,
  hasLiveProcesses,
  initSkippedText,
  noSandboxWhereOfWorkspace,
  initSkippedNoSandbox,
  must,
  noteAgentUpdate,
  notify,
  oneLine,
  releaseLiveRequests,
  setAgent,
  skippedNoSandbox,
} from "./helpers.ts";
import { PLATFORM_PAUSE_FOLLOWUP_SKIPPED, platformPaused } from "./platform.ts";

/**
 * 追问汇报（4.8）。不预设有 Dot（m2-spec 6.3）：你直接建的 Agent 也会收到，交接前后写法一致。
 * 和 supervisor.ts 的开发者指令、report-server.ts 的 submit_report 说明用同一个说法"需要别人决定的事"。
 */
export const FOLLOWUP_TEXT =
  "这一轮你还没有调用 submit_report 交回汇报。请现在调用 submit_report：写明状态、做了什么、改动在哪里、遗留问题、需要别人决定的事。不要再做别的改动。";
export const LIMIT_RESUME_TEXT = "额度已恢复，请继续之前的工作。";

// ---------- 不支持 MCP 的智能体怎么汇报（m4-spec 6.2，D-40、design 5.3） ----------

/** 附在任务简报末尾的汇报要求：没有 submit_report 工具，按格式写最后一条回复。 */
export const REPORT_FORMAT_TEXT = [
  "【汇报要求】这里没有 submit_report 工具。每一轮做完后，最后一条回复按下面的格式写汇报，平台从这里读：",
  "【汇报】",
  "状态：完成 / 部分完成 / 受阻 / 失败（四选一）",
  "做了什么：……",
  "改动在哪里：……",
  "遗留问题：……",
  "需要别人决定的事：……",
].join("\n");

/** 不支持 MCP 的智能体的追问（照 D-137）：和 FOLLOWUP_TEXT 一个意思，只是改成按格式写最后一条回复。 */
export const NO_MCP_FOLLOWUP_TEXT =
  "这一轮你还没有按格式交回汇报。请现在回复一段以【汇报】开头的汇报，各字段一行一个：状态（完成、部分完成、受阻、失败四选一）、做了什么、改动在哪里、遗留问题、需要别人决定的事。不要再做别的改动。";

const REPORT_FIELDS: readonly [string, "status" | "summary" | "changes" | "openIssues" | "decisionsNeeded"][] = [
  ["状态", "status"],
  ["做了什么", "summary"],
  ["改动在哪里", "changes"],
  ["遗留问题", "openIssues"],
  ["需要别人决定的事", "decisionsNeeded"],
];

const REPORT_STATUS: Readonly<Record<string, Report["status"]>> = {
  完成: "done",
  done: "done",
  部分完成: "partial",
  partial: "partial",
  受阻: "blocked",
  blocked: "blocked",
  失败: "failed",
  failed: "failed",
};

/**
 * 从最后一条回复里解析汇报（m4-spec 6.2）：取最后一段【汇报】开头的文字，字段各占一行（冒号全角半角都认），
 * 字段的值可以续到下一行，直到下一个字段。找不到这一段、或者状态认不出的，返回 null（算没汇报，照 D-137 追问）。
 */
export function parseReportBlock(message: string): Report | null {
  const at = message.lastIndexOf("【汇报】");
  if (at < 0) return null;
  const out: Record<string, string> = {};
  let cur: string | null = null;
  for (const raw of message.slice(at + "【汇报】".length).split(/\r?\n/)) {
    const line = raw.trim();
    const field = REPORT_FIELDS.find(([label]) => line.startsWith(`${label}：`) || line.startsWith(`${label}:`));
    if (field) {
      cur = field[1];
      out[cur] = line.slice(field[0].length + 1).trim();
    } else if (cur && line) {
      out[cur] = out[cur] ? `${out[cur]}\n${line}` : line;
    }
  }
  const status = REPORT_STATUS[(out.status ?? "").replace(/[。.；;，,\s]+$/u, "").trim().toLowerCase()];
  if (!status) return null;
  return { status, summary: out.summary ?? "", changes: out.changes ?? "", openIssues: out.openIssues ?? "", decisionsNeeded: out.decisionsNeeded ?? "" };
}

/**
 * 发给 Agent 的任务简报：不支持 MCP 的，末尾附上汇报要求（m4-spec 6.2）；工作区因为没有沙箱没跑初始化命令的，
 * 写明"需要的依赖自己装"（第 10 节）。
 */
export function briefText(d: Draft, a: Pick<Agent, "brief" | "capabilities" | "workspaceId" | "executionKind" | "preset" | "effectiveNetwork" | "hostEnvironment">): string {
  const parts = [a.brief];
  if (a.executionKind === "host") parts.push(`【电脑任务】不绑定项目，不运行 Git 初始化、检查点提交或项目检查。实际权限：${a.preset}，外部联网：${a.effectiveNetwork ? "开启" : "关闭"}；工作环境第 ${a.hostEnvironment?.generation ?? 1} 代。汇报应写明查询结果、实际改动和结果文件位置。`);
  if (a.workspaceId && initSkippedNoSandbox(d, a.workspaceId)) parts.push(`【平台说明】${initSkippedText(d, a.workspaceId)}`);
  if (!a.capabilities.reports.supportsMcp) parts.push(REPORT_FORMAT_TEXT);
  return parts.join("\n\n");
}

/**
 * 接续说明（m4-spec 6.2）：会话恢复不了（不能恢复的智能体、重新打开后会话文件已经删了的 dsh 和 Claude）时，
 * 开新会话，开头附上原来的任务简报、最近一次汇报（没有就用最后一条回复），以及"工作区里的改动都还在"。平台写的，不调模型。
 */
export function continuationText(d: Draft, a: Agent): string {
  const turns = d.find("agentTurns", { agentId: a.id }, { orderBy: "ordinal", desc: true });
  const reported = turns.find((t) => t.report !== null);
  const replied = turns.find((t) => !!t.lastAgentMessage);
  const last = reported?.report
    ? `【你最近一次的汇报】\n${formatReport(reported.report, reported.reportFile)}`
    : replied?.lastAgentMessage
      ? `【你最后一条回复】\n${clip(replied.lastAgentMessage, 4000)}`
      : "（你还没有交回过汇报，也没有回复过。）";
  return [
    a.executionKind === "host"
      ? `【平台的接续说明】这是一个新会话，当前工作环境第 ${a.hostEnvironment?.generation ?? 1} 代；旧工作文件可能已清理或丢失。下面的简报只作背景，不是重新执行指令。之前发出的系统操作可能已经执行，结果未确认的命令请先核实，禁止自动重放安装、删除、移动等操作。`
      : "【平台的接续说明】原来的会话没法恢复，这是一个新会话。下面是你原来的任务简报和最近的进展，工作区里的改动都还在，接着做就行。",
    `【原来的任务简报】\n${briefText(d, a)}`,
    last,
  ].join("\n\n");
}

/**
 * 开新会话的 agent.start（m4-spec 5.4）。Claude 的会话编号由决策函数在这里生成（d.newId，重放时不变），随效果下发，
 * 同时记成 nativeThreadId：进程起来之前编号就已经落库；开成功之前记为 nativeThreadPending，开失败了下一轮不恢复它。
 * ACP 和 Antigravity 的新会话由智能体给编号，先清掉旧的。Codex 照旧。
 * 新会话一律用新的汇报服务名 opendots_agent（m5-spec 5.10 第 1 点）；M5 之前开始的会话恢复时保留原名。
 * 返回要并进 Agent 的字段。
 */
function startSessionEffect(d: Draft, a: Agent, generation: number, turnId: string, text: string): Partial<Agent> {
  const reportServerName = AGENT_MCP_SERVER_NAME;
  if (a.driver === "claude") {
    const raw = d.newId("agent");
    const sessionId = raw.slice(raw.indexOf("_") + 1);
    d.effect({ type: "agent.start", payload: { agentId: a.id, generation, turnId, text, sessionId } });
    return { nativeThreadId: sessionId, nativeThreadPending: true, reportServerName };
  }
  d.effect({ type: "agent.start", payload: { agentId: a.id, generation, turnId, text } });
  return a.driver === "acp" || a.driver === "antigravity" ? { nativeThreadId: null, reportServerName } : { reportServerName };
}

export function isPlatformWorktree(d: Draft, workspaceId: string | null): boolean {
  if (!workspaceId) return false;
  return d.get("workspaces", workspaceId)?.kind === "worktree";
}

/** 停机恢复和意外退出没有收尾状态，检查点和对应轮次直接绑定。 */
export function queueRecoveryCheckpoint(d: Draft, a: Agent): void {
  if (a.executionKind === "host" || !a.workspaceId || !a.currentTurnId || !isPlatformWorktree(d, a.workspaceId)) return;
  const turn = d.get("agentTurns", a.currentTurnId);
  if (!turn) return;
  const recoveryCheckpointEffectId = d.effect({
    type: "checkpoint.commit",
    payload: { agentId: a.id, workspaceId: a.workspaceId, turnId: turn.id, turnOrdinal: turn.ordinal, marker: "stop" },
  });
  if (a.workOrderId && d.get("workOrders", a.workOrderId)?.managed)
    d.put("agentTurns", { ...turn, recoveryCheckpointEffectId, recoveryGeneration: a.generation });
}

// ---------- 轮次 ----------

function reportedAtStart(d: Draft, a: Agent): AgentTurn["reportedCost"] {
  if (a.driver !== "claude" && a.driver !== "acp") return;
  const rt = d.get("agentRuntimes", a.runtimeId);
  if (!rt || rt.kind !== a.driver) return;
  const remote = rt.kind === "claude" && !!rt.machineId;
  const subscription = rt.kind === "claude" && rt.claude?.auth === "subscription";
  if (!remote && !subscription && rt.modelApi?.useProxy) return;
  return {
    startUsd: Math.max(0, a.costUsd ?? 0),
    lastUsd: null,
    source: remote ? (a.remoteCostSource ?? "unknown_auth") : subscription ? "unmetered" : "agent_reported",
    model: a.model,
  };
}

export function newTurn(d: Draft, a: Agent, kind: AgentTurn["kind"], input: string, answerRequestIds: string[] = []): AgentTurn {
  const reportedCost = reportedAtStart(d, a);
  const turn = d.put("agentTurns", {
    id: d.newId("agentTurn"),
    agentId: a.id,
    ordinal: a.turnCount,
    kind,
    status: "running",
    nativeTurnId: null,
    input,
    answerRequestIds,
    checkpointCommit: null,
    checkpointError: null,
    report: null,
    reportFile: null,
    scope: null,
    checkRunId: null,
    endKind: null,
    failure: null,
    lastAgentMessage: null,
    startedAt: d.now,
    completedAt: null,
    toolCalls: 0,
    repeat: null,
    // 里程碑 5（m5-spec 6.2）：花费按开始时的归属汇总；spend 由 agent.spend.record 写（C 块）。
    dotId: a.dotId,
    workOrderId: a.workOrderId,
    spend: null,
    ...(reportedCost ? { reportedCost } : {}),
  });
  workflowTurnStarted(d, a, turn);
  return turn;
}

/** 已回答、等着用新消息送出的提问（D-155）：下次开新一轮时附在前面。 */
export function answersToSend(d: Draft, agentId: string): { ids: string[]; text: string } {
  const rs = d
    .find("requests", { agentId, kind: "agent_question", status: "answered", responseCapability: "message" }, { orderBy: "createdAt" })
    .filter((r) => r.response !== null);
  const parts = rs.map((r) => {
    const resp = r.response as { text?: string | null; optionId?: string | null } | null;
    const answer = resp?.text ?? r.options.find((o) => o.id === resp?.optionId)?.label ?? resp?.optionId ?? "";
    return `【你之前的提问】${r.body}\n【回答（来自${r.answeredBy === "user" ? "用户" : "Dot"}）】${answer}`;
  });
  return { ids: rs.map((r) => r.id), text: parts.join("\n\n") };
}

export function outboxText(msgs: readonly OutboxMessage[]): string {
  return msgs.map((m) => (m.from === "user" ? `【用户】${m.text}` : m.text)).join("\n\n");
}

/**
 * 开新一轮（4.9）：进程在就 agent.send；有原生线程就先恢复会话；从没开过线程的按 agent.start 重新启动。
 * 待发列表里的消息全部拼进这一轮。
 */
export function beginTurn(d: Draft, agentId: string, kind: AgentTurn["kind"], prefix: string | null, repair = false): Agent {
  const a = must(d, "agents", agentId);
  const answers = answersToSend(d, a.id);
  // 任务简报从没送到过（比如第一次启动就失败了）：重新开线程时把简报放在最前面。
  // Claude 的会话编号派活时就记下了（m4-spec 5.4），简报没送到就当会话没开过，用新编号重新开。
  const fresh = !a.briefSent && (!a.nativeThreadId || a.driver === "claude");
  // 空闲关闭已经在跑（5.6）：当作进程不在，先恢复会话。还没开始的在下面取消，进程留着用。
  const closing = d.effects({ queueKey: `agent:${a.id}`, type: ["agent.close_idle"], status: ["running"] }).length > 0;
  const loaded = a.sessionLoaded && !closing;
  // 会话恢复不了（m4-spec 6.2）：不能恢复的智能体，或者重新打开后没有会话可恢复的 dsh、Claude，
  // 或者 Claude 预先定下的会话编号还没真开起来过（上次开会话失败，5.4）。开新会话，附上接续说明。
  const thread = a.nativeThreadId && !a.nativeThreadPending ? a.nativeThreadId : null;
  const continuation = !loaded && !fresh && (a.executionKind === "host" || a.driver !== "codex") && (!thread || !a.capabilities.sessions.resumable);
  // 数据目录搬过家、还没告诉过它的（m5-spec 10.5 第 4、5 点，handlers/data-dir.ts）：接在接续说明后面、别的消息前面。
  const moved = fresh ? null : relocationNote(d, a);
  const uncertain = a.executionKind === "host" && d.find("items", { agentId: a.id, type: "command", status: "failed" }).some((i) => i.outputTail?.includes(HOST_UNCONFIRMED)) ? `【平台说明】${HOST_UNCONFIRMED}` : null;
  const parts = [uncertain, fresh ? briefText(d, a) : null, continuation ? continuationText(d, a) : null, moved, prefix, answers.text, outboxText(a.outbox)].filter(
    (x): x is string => !!x && x.length > 0,
  );
  const text = parts.join("\n\n") || "请继续。";
  // Claude SDK 按 query 累计，恢复同一线程也新开 query。ACP 恢复同一会话时沿用上轮终值。
  const reset = !loaded && (a.driver === "claude" || (a.driver === "acp" && (fresh || !thread || continuation)));
  const counter = reset ? { costUsd: null, ...(a.remoteCostSource ? { remoteCostSource: "unknown_auth" as const } : {}) } : {};
  const turn = newTurn(d, { ...a, ...counter }, fresh ? "brief" : kind, text, answers.ids);
  const outboxIds = a.outbox.map((m) => m.id);
  // 排着的插话已经并进这一轮，取消掉。
  for (const rec of d.effects({ queueKey: `agent:${a.id}`, status: ["pending"], type: ["agent.steer"] })) d.cancelEffect(rec);
  const common: Partial<Agent> = {
    ...counter,
    currentTurnId: turn.id,
    turnCount: a.turnCount + 1,
    outbox: [],
    pendingAnswerRequestIds: [],
    // 额度续跑的意图留到这一轮真正开始，重启时退回 queued 还能续跑（5.8）。
    pendingIntent: kind === "limit_resume" ? "limit_resume" : null,
    queuedAt: null,
    queuedFrom: null,
    limited: null,
    stopReason: null,
    failReason: null,
    finishing: null,
    interruptRequested: false,
  };
  // 空闲关闭已经排上了（5.6）：还没开始的取消掉，进程留着用；已经在关的，上面已经当作进程不在。
  for (const rec of d.effects({ queueKey: `agent:${a.id}`, type: ["agent.close_idle"], status: ["pending"] })) d.cancelEffect(rec);
  if (loaded) {
    d.effect({ type: "agent.send", payload: { agentId: a.id, turnId: turn.id, text, outboxIds, ...(repair && { repair: true as const }) } });
    return setAgent(d, a.id, { ...common, status: "running" });
  }
  const generation = a.generation + 1;
  if (thread && !fresh && !continuation) {
    d.effect({ type: "agent.ensure_session", payload: { agentId: a.id, generation, turn: { turnId: turn.id, text } } });
    return setAgent(d, a.id, { ...common, status: "starting", generation, sessionLoaded: false });
  }
  const session = startSessionEffect(d, a, generation, turn.id, text);
  return setAgent(d, a.id, { ...common, ...session, status: "starting", generation, sessionLoaded: false });
}

/** 第一次启动：发任务简报（2.3）。待发列表里的消息留到简报这一轮收尾后发。 */
export function startWithBrief(d: Draft, agentId: string): Agent {
  const a = must(d, "agents", agentId);
  const text = briefText(d, a);
  const turn = newTurn(d, { ...a, costUsd: null }, "brief", text);
  const generation = a.generation + 1;
  const session = startSessionEffect(d, a, generation, turn.id, text);
  return setAgent(d, a.id, {
    ...session,
    costUsd: null,
    status: "starting",
    generation,
    currentTurnId: turn.id,
    turnCount: a.turnCount + 1,
    pendingIntent: null,
    queuedAt: null,
    queuedFrom: null,
    stopReason: null,
    failReason: null,
  });
}

// ---------- 汇报的写法 ----------

export function formatReport(r: Report, reportFile: string | null): string {
  const lines = [`状态：${r.status}`, `做了什么：${r.summary}`];
  if (r.changes) lines.push(`改动：${r.changes}`);
  if (r.openIssues) lines.push(`遗留问题：${r.openIssues}`);
  if (r.decisionsNeeded) lines.push(`需要你决定：${r.decisionsNeeded}`);
  let text = lines.join("\n");
  if (reportFile || text.length > 8000) {
    text = `${text.slice(0, 6000)}\n…（全文已保存，可用 agent_read 读取这一轮的汇报）`;
  }
  return text;
}

// ---------- 收尾流程（4.8） ----------

export function enterFinishing(
  d: Draft,
  agentId: string,
  turnId: string,
  endKind: TurnEndKind,
  failureMessage: string | null,
  followupSkippedReason: string | null = null,
): void {
  const a = must(d, "agents", agentId);
  const turn = must(d, "agentTurns", turnId);
  setAgent(d, a.id, {
    status: "finishing",
    interruptRequested: false,
    finishing: {
      turnId,
      endKind,
      step: 1,
      followupAsked: turn.kind === "followup",
      followupSkippedReason: followupSkippedReason ?? (a.sessionLoaded ? null : "进程退出，没有追问汇报"),
      failureMessage,
      checkpointEffectId: null,
      checkRunId: null,
      scopeEffectId: null,
      drainForced: false,
      startedAt: d.now,
    },
  });
  advanceFinishing(d, agentId);
}

function queueTurnCheckpoint(d: Draft, turn: AgentTurn, workspaceId: string): string {
  return d.effect({
    type: "checkpoint.commit",
    payload: { agentId: turn.agentId, workspaceId, turnId: turn.id, turnOrdinal: turn.ordinal, marker: "turn" },
  });
}

/** 按快照里记下的步骤往下走，遇到要等的动作就停。重启后也从这里继续（5.8）。 */
export function advanceFinishing(d: Draft, agentId: string): void {
  for (let guard = 0; guard < 12; guard++) {
    const a = must(d, "agents", agentId);
    const f = a.finishing;
    if (a.status !== "finishing" || !f) return;
    const turn = must(d, "agentTurns", f.turnId);
    const save = (patch: Partial<NonNullable<Agent["finishing"]>>) => setAgent(d, a.id, { finishing: { ...f, ...patch } });
    switch (f.step) {
      case 1: {
        const running = d.find("items", { agentId: a.id, turnId: turn.id, type: "command", status: "in_progress" });
        if (running.length > 0 && !f.drainForced && a.sessionLoaded) return;
        save({ step: 2 });
        break;
      }
      case 2: {
        if (a.executionKind === "host" || !a.workspaceId || !isPlatformWorktree(d, a.workspaceId)) {
          save({ step: 3 });
          break;
        }
        if (f.checkpointEffectId) return; // 等结果
        save({ checkpointEffectId: queueTurnCheckpoint(d, turn, a.workspaceId) });
        return;
      }
      case 3: {
        // 不支持 MCP 的智能体（m4-spec 6.2）：从最后一条回复里解析汇报。
        let report = turn.report;
        if (!report && !a.capabilities.reports.supportsMcp && turn.lastAgentMessage) {
          report = parseReportBlock(turn.lastAgentMessage);
          if (report) d.put("agentTurns", { ...turn, report });
        }
        if (f.endKind !== "normal" || report) {
          save({ step: f.endKind === "normal" ? 4 : 5 });
          break;
        }
        const hasQueued = a.outbox.length > 0 || a.pendingAnswerRequestIds.length > 0;
        if (!f.followupAsked && !f.followupSkippedReason && !hasQueued && a.sessionLoaded && platformPaused(d)) {
          // 全局暂停期间不追问（m6-spec 4.7 第 5 点：平台不开新的一轮）：不管这一轮是暂停前开的、平台的打断没成功照常结束的，
          // 还是你在暂停期间让它开的。Dot 收到"没有汇报"，原因写明。
          save({ step: 5, followupSkippedReason: PLATFORM_PAUSE_FOLLOWUP_SKIPPED });
          break;
        }
        if (a.workOrderId && d.get("workOrders", a.workOrderId)?.managed) {
          save({ step: 5, followupSkippedReason: "本版只批准一次派发，未收到报告，请核对后手动修订" });
          break;
        }
        if (a.workflowId && !report) {
          save({ step: 5, followupSkippedReason: "工作流未获额外报告追问的付费操作授权，已受阻，请先核实结果" });
          break;
        }
        if (!f.followupAsked && !f.followupSkippedReason && !hasQueued && a.sessionLoaded) {
          const followup = a.capabilities.reports.supportsMcp ? FOLLOWUP_TEXT : NO_MCP_FOLLOWUP_TEXT;
          const ft = newTurn(d, a, "followup", followup);
          d.effect({ type: "agent.followup_report", payload: { agentId: a.id, turnId: ft.id, text: followup } });
          setAgent(d, a.id, { status: "running", currentTurnId: ft.id, turnCount: a.turnCount + 1, finishing: null });
          return;
        }
        if (hasQueued && !f.followupAsked && !f.followupSkippedReason) {
          // 有存着的消息：不追问，直接发（D-154）。
          finishTo(d, a.id, "idle");
          return;
        }
        save({ step: 5 });
        break;
      }
      case 4: {
        if (a.executionKind === "host" || !a.workspaceId) { save({ step: 5 }); break; }
        if (!f.scopeEffectId && !f.checkRunId) {
          let scopeEffectId: string | null = null;
          let checkRunId: string | null = null;
          if (a.changeScope && a.changeScope.length > 0) {
            scopeEffectId = d.effect({ type: "scope_check.execute", payload: { agentId: a.id, turnId: turn.id, workspaceId: a.workspaceId } });
          }
          const ws = d.get("workspaces", a.workspaceId);
          // 按每条命令的运行时机挑（6.4）：只读预设的 Agent 只跑打开了"只读 Agent 也跑"的。
          const approved = ws ? d.find("commandConfigs", { projectId: ws.projectId, kind: "check", status: "approved" }) : [];
          const checks = selectChecks(approved, { when: "after_report", preset: a.preset });
          if (checks.length > 0) {
            checkRunId = d.newId("checkRun");
            d.put("checkRuns", {
              id: checkRunId,
              kind: "check",
              agentId: a.id,
              turnId: turn.id,
              mergeId: null,
              workspaceId: a.workspaceId,
              status: "running",
              results: [],
              artifacts: [],
              tree: null,
              startedAt: d.now,
              completedAt: null,
            });
            d.effect({ type: "check_run.execute", payload: { checkRunId, agentId: a.id, workspaceId: a.workspaceId, kind: "check" } });
            d.put("agentTurns", { ...turn, checkRunId });
          }
          if (!scopeEffectId && !checkRunId) {
            save({ step: 5 });
            break;
          }
          save({ scopeEffectId, checkRunId });
          return;
        }
        const scopeDone = !f.scopeEffectId || turn.scope !== null;
        const cr = f.checkRunId ? d.get("checkRuns", f.checkRunId) : null;
        const checkDone = !f.checkRunId || (cr !== null && cr.status !== "running");
        if (!scopeDone || !checkDone) return;
        save({ step: 5 });
        break;
      }
      case 5: {
        deliverTurnOutcome(d, a, turn, f);
        save({ step: 6 });
        break;
      }
      case 6: {
        if (f.endKind === "usage_limit") {
          workflowTurnFinished(d, a, turn, false);
          enterLimited(d, a.id);
          return;
        }
        finishTo(d, a.id, turn.report ? "completed" : "idle");
        return;
      }
      default:
        return;
    }
  }
}

function finishTo(d: Draft, agentId: string, status: "idle" | "completed"): void {
  const a = must(d, "agents", agentId);
  const turn = a.finishing?.turnId ? d.get("agentTurns", a.finishing.turnId) : null;
  if (turn) workflowTurnFinished(d, a, turn, a.finishing?.endKind === "normal");
  setAgent(d, agentId, { status, finishing: null });
}

function deliverTurnOutcome(d: Draft, a: Agent, turn: AgentTurn, f: NonNullable<Agent["finishing"]>): void {
  const notes: string[] = [];
  if (turn.checkpointError) notes.push(`检查点提交失败，改动还在工作目录里：${turn.checkpointError}`);
  const report = turn.report;
  // 全局暂停打断的（m6-spec 4.7 第 2 点）：说明是平台暂停了所有工作，不写"你中断了"；继续以后不自动续跑（口径同重启对账的平台说明）。
  const byPlatform = f.endKind === "interrupt" && turn.interruptedBy === "platform";
  const kindNote: Record<TurnEndKind, string> = {
    normal: "",
    interrupt: byPlatform ? "平台暂停了所有工作，这一轮被打断，没有跑检查。继续以后不会自动续跑，要不要续跑由你决定。" : "这一轮被中断，没有跑检查。",
    usage_limit: "这一轮因为额度受限而失败，没有跑检查。",
    failure: "这一轮失败了，没有跑检查。",
  };
  if (report) {
    const head = kindNote[f.endKind];
    const scopeNote = a.executionKind !== "host" && f.endKind === "normal" && !a.changeScope?.length ? "（未声明改动范围）" : "";
    const targetNote = a.executionKind === "host" ? `电脑任务；实际权限 ${a.preset}；外部联网${a.effectiveNetwork ? "开启" : "关闭"}；工作环境第 ${a.hostEnvironment?.generation ?? 1} 代。` : "";
    const text = [head, targetNote, formatReport(report, turn.reportFile), scopeNote, ...notes].filter(Boolean).join("\n");
    deliverToAgentDot(d, a, "agent_report", "agent", text, { turn: turn.id });
  }
  if (f.endKind === "normal") {
    if (!report) {
      const why = f.followupSkippedReason ?? "追问后仍然没有汇报";
      const last = turn.lastAgentMessage ? `\nAgent 最后一条消息：\n${clip(turn.lastAgentMessage, 4000)}` : "";
      const missing = a.capabilities.reports.supportsMcp ? "没有调用 submit_report" : "没有按格式交回汇报";
      deliverToAgentDot(d, a, "agent_no_report", "platform", `这一轮${missing}（${why}）。${notes.join("\n")}${last}`, { turn: turn.id });
    }
    const cr = f.checkRunId ? d.get("checkRuns", f.checkRunId) : null;
    if (cr && skippedNoSandbox(cr)) {
      // 没有沙箱（m4-spec 第 10 节）：检查没跑，也没在沙箱外跑。
      deliverToAgentDot(
        d,
        a,
        "check_result",
        "platform",
        `项目检查：跳过：没有沙箱。${noSandboxWhereOfWorkspace(d, a.workspaceId)}，检查命令没有跑（${cr.results.map((r) => r.name).join("、")}），也不在沙箱外跑；改动没有经过项目检查。`,
        { turn: turn.id, check: cr.id },
      );
    } else if (cr) {
      const lines = cr.results.map((r) => `- ${r.name}：${r.status}${r.exitCode !== null ? `（退出码 ${r.exitCode}）` : ""}，${r.durationMs < 1000 ? "不到 1 秒" : `${Math.round(r.durationMs / 1000)} 秒`}`);
      const failed = cr.results.filter((r) => r.status !== "passed" && r.status !== "skipped");
      const tails = failed.map((r) => `【${r.name} 输出末尾】\n${clip(r.outputTail, 3000)}`);
      deliverToAgentDot(d, a, "check_result", "platform", [`项目检查：${cr.status}`, ...lines, ...tails].join("\n"), { turn: turn.id, check: cr.id });
      if (cr.artifacts.length > 0) {
        deliverToAgentDot(
          d,
          a,
          "check_artifacts",
          "platform",
          `项目检查留下了这些新文件，已从检查点提交里排除，建议加进 .gitignore：\n${cr.artifacts.slice(0, 50).join("\n")}`,
          { turn: turn.id },
        );
      }
    }
    if (turn.scope && turn.scope.outOfScope.length > 0) {
      deliverToAgentDot(
        d,
        a,
        "scope_violation",
        "platform",
        `这些改动不在声明的改动范围里（只提醒，不阻止）：\n${turn.scope.outOfScope.slice(0, 100).join("\n")}`,
        { turn: turn.id },
      );
    }
    return;
  }
  if (f.endKind === "failure") {
    const last = turn.lastAgentMessage ? `\nAgent 最后一条消息：\n${clip(turn.lastAgentMessage, 4000)}` : "";
    deliverToAgentDot(d, a, "agent_error", "platform", `这一轮失败：${f.failureMessage ?? turn.failure?.message ?? "原因未知"}${last}`, { turn: turn.id });
  }
  if (byPlatform && !report) {
    // 被全局暂停打断、没交汇报（Codex、dsh 被打断时多半交不了）：不投的话 Dot 继续以后什么都收不到，这些 Agent 就一直闲着。
    // Dot 暂停着，这条排着（pending），继续以后 dot.wake 时拼进一批。
    const last = turn.lastAgentMessage ? `\nAgent 最后一条消息：\n${clip(turn.lastAgentMessage, 4000)}` : "";
    deliverToAgentDot(
      d,
      a,
      "agent_no_report",
      "platform",
      `平台暂停了所有工作，打断了 Agent「${oneLine(a.title, 120)}」（${a.id}）这一轮，没有交回汇报，${a.executionKind === "host" ? "电脑任务文件保留；已经发出的系统操作结果可能未确认，续跑前请先核实" : "工作区里的改动都在"}。` +
        `继续以后不会自动续跑，要不要续跑由你决定：${a.dotId ? "用 agent_send 发消息" : "给它发一条消息"}，平台会先恢复会话再开新一轮。${notes.length ? `\n${notes.join("\n")}` : ""}${last}`,
      { turn: turn.id },
    );
  }
}

/** 一轮因为额度失败（4.8 额度信号）。 */
function enterLimited(d: Draft, agentId: string): void {
  const a = must(d, "agents", agentId);
  const acc = ensureAccount(d, a);
  const cands = [acc.limitedUntil, acc.lastSnapshot?.resetsAt ?? null].filter((x): x is string => !!x && x > d.now).sort();
  const resumeAt = cands.length > 0 ? cands[cands.length - 1]! : null;
  if (resumeAt && (!acc.limitedUntil || acc.limitedUntil < resumeAt)) {
    d.put("accounts", { ...acc, limitedUntil: resumeAt, updatedAt: d.now,
      limitObservation: { at: d.now, loginGeneration: d.get("agentRuntimes", a.runtimeId)?.status.loginGeneration ?? null },
    });
  }
  if (a.workOrderId && d.get("workOrders", a.workOrderId)?.managed) {
    setAgent(d, a.id, { status: "idle", finishing: null, limited: null, pendingIntent: null });
    deliverToAgentDot(d, a, "agent_limited", "platform", "执行额度不足，未自动续跑。请先核对已有结果与费用，再修订并重新确认。");
    return;
  }
  setAgent(d, a.id, { status: "limited", finishing: null, limited: { sinceSequence: d.lastSequence() + 1, resumeAt } });
  const when = resumeAt ? `平台会在 ${resumeAt} 自动续跑。` : "取不到恢复时间，不会自动续跑，需要时用 agent_send 手动续跑。";
  deliverToAgentDot(d, a, "agent_limited", "platform", `Agent 的额度受限。${when}`);
  if (!resumeAt) notify(d, "agent_limited_no_reset", `${a.title} 额度受限`, "取不到恢复时间，没有设自动续跑。", { dotId: a.dotId, agentId: a.id });
}

// ---------- 停止（4.5） ----------

export interface StopOptions {
  by: "user" | "dot" | "work_order" | "platform";
  reason: string;
  /** 派活未获批准：由"你的回复"告知，不另投"Agent 已停止"（2.3）。 */
  silent?: boolean;
}

function cancelAgentEffect(d: Draft, rec: EffectRecord): void {
  d.cancelEffect(rec);
  // 还没开始的项目检查不会再有结果，正在跑的会由执行器提交取消结果。
  if (rec.status === "pending" && rec.body.type === "check_run.execute") {
    const cr = d.get("checkRuns", rec.body.payload.checkRunId);
    if (cr?.status === "running") d.put("checkRuns", { ...cr, status: "cancelled", completedAt: d.now });
  }
}

export function stopAgent(d: Draft, agentId: string, opt: StopOptions): Agent {
  const a = must(d, "agents", agentId);
  if (a.status === "stopping" || a.status === "stopped" || a.status === "archived") return a;
  const dropped = a.outbox;
  for (const rec of d.effects({ queueKey: `agent:${a.id}`, status: ["pending", "running"] })) {
    // 检查点提交照样做：改动要留在工作区的提交里（4.5、4.8）。
    if (rec.body.type === "checkpoint.commit" || rec.body.type === "agent.environment.clean") continue;
    cancelAgentEffect(d, rec);
  }
  if (a.spawnApprovalRequestId) {
    const r = d.get("requests", a.spawnApprovalRequestId);
    if (r && r.status === "pending") d.put("requests", { ...r, status: "cancelled", resolvedAt: d.now });
  }
  cancelWorkspaceInitIfUnused(d, a);
  const live = a.sessionLoaded || hasLiveProcesses(d, a.id) || ["starting", "running", "waiting", "finishing"].includes(a.status);
  const base: Partial<Agent> = {
    outbox: [],
    pendingAnswerRequestIds: [],
    pendingIntent: null,
    queuedAt: null,
    queuedFrom: null,
    spawnApprovalRequestId: null,
    limited: null,
    finishing: null,
    interruptRequested: false,
    stopReason: opt.reason || null,
  };
  if (!live) {
    releaseLiveRequests(d, a.id, "Agent 已停止");
    const next = setAgent(d, a.id, { ...base, status: "stopped" });
    if (!opt.silent) deliverStopped(d, next, dropped, null);
    return next;
  }
  const busy = ["starting", "running", "waiting", "finishing"].includes(a.status);
  if (a.status === "finishing" && a.currentTurnId && a.workOrderId && d.get("workOrders", a.workOrderId)?.managed) {
    const turn = d.get("agentTurns", a.currentTurnId);
    const id = a.finishing?.step === 2 ? a.finishing.checkpointEffectId : null;
    if (turn) d.put("agentTurns", { ...turn, finishLost: true,
      ...(id ? { recoveryCheckpointEffectId: id, recoveryGeneration: a.generation } : {}) });
  }
  const next = setAgent(d, a.id, {
    ...base,
    status: "stopping",
    stopping: {
      requestedAt: d.now,
      by: opt.by,
      terminateIssuedAt: d.now,
      timedOut: false,
      droppedMessages: dropped,
      checkpointEffectId: null,
      turnIdAtStop: busy ? a.currentTurnId : null,
    },
  });
  // 有进行中的轮次、会话也在：先 interrupt()，不等它结束（4.5 第 2 步）；结束进程树紧跟着做。
  const interruptTurnId = (a.status === "running" || a.status === "waiting") && a.currentTurnId && a.sessionLoaded ? a.currentTurnId : null;
  d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: a.id, reason: "stop", interruptTurnId } });
  return next;
}

/** 停止在等工作区初始化的 Agent 时，没有别的 Agent 在等，就一并取消初始化（2.3）。 */
function cancelWorkspaceInitIfUnused(d: Draft, a: Agent): void {
  // 只有在排队等工作区的 Agent 才算"在等"；别的状态（比如 failed 后你手动重新初始化）不动初始化。
  if (a.status !== "queued") return;
  if (a.executionKind === "host" || !a.workspaceId) return;
  const ws = d.get("workspaces", a.workspaceId);
  if (!ws || (ws.status !== "initializing" && ws.status !== "creating")) return;
  const others = d.find("agents", { workspaceId: ws.id, status: "queued" }).filter((o) => o.id !== a.id);
  if (others.length > 0) return;
  let touched = false;
  for (const rec of d.effects({ queueKey: `workspace:${ws.id}`, type: ["workspace.init"] })) {
    d.cancelEffect(rec);
    touched = true;
  }
  if (!touched) return;
  d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "workspace", ownerId: ws.id, reason: "stop" } });
  // 正在执行的初始化会以"已取消"提交结果，到时转为 init_failed；还没开始的直接转。
  if (d.effects({ queueKey: `workspace:${ws.id}`, status: ["running"] }).length === 0) {
    d.put("workspaces", { ...ws, status: "init_failed", initFailReason: "已取消", updatedAt: d.now });
  }
}

/** 停止的第 4 步（4.5）：进程都确认结束后做检查点提交，再改为 stopped。 */
export function continueStop(d: Draft, agentId: string): void {
  const a = d.get("agents", agentId);
  if (!a || a.status !== "stopping" || !a.stopping) return;
  if (a.stopping.checkpointEffectId) return;
  if (hasLiveProcesses(d, a.id)) return;
  const turnId = a.stopping.turnIdAtStop ?? lastTurn(d, a.id)?.id ?? null;
  if (a.executionKind !== "host" && a.workspaceId && isPlatformWorktree(d, a.workspaceId) && turnId) {
    const turn = d.get("agentTurns", turnId);
    // A lost session may already have a checkpoint in the agent queue. Its
    // trailer belongs to the original turn, so a second stop marker cannot
    // reconstruct that proof after the first action commits the changes.
    const eff = turn?.recoveryCheckpointEffectId ?? d.effect({
      type: "checkpoint.commit",
      payload: { agentId: a.id, workspaceId: a.workspaceId, turnId, turnOrdinal: turn?.ordinal ?? 0, marker: "stop" },
    });
    setAgent(d, a.id, { stopping: { ...a.stopping, checkpointEffectId: eff }, sessionLoaded: false });
    return;
  }
  finalizeStop(d, a.id, null);
}

export function finalizeStop(d: Draft, agentId: string, checkpointNote: string | null): void {
  const a = must(d, "agents", agentId);
  markUnconfirmedHostCommands(d, a);
  const source = a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
  if (source) workflowTurnFinished(d, a, source, false);
  if (a.status !== "stopping" || !a.stopping) return;
  const turn = a.stopping.turnIdAtStop ? d.get("agentTurns", a.stopping.turnIdAtStop) : null;
  // 轮次没等到结束进程就没了：推进了队列、还没处理的插话也没送到（m4-spec 5.8）。
  const lost = turn && turn.status === "running" ? (turn.queuedSteers ?? []) : [];
  if (turn && turn.status === "running") d.put("agentTurns", { ...turn, status: "interrupted", completedAt: d.now, ...(lost.length > 0 ? { queuedSteers: [] } : {}) });
  releaseLiveRequests(d, a.id, "Agent 已停止");
  const dropped = [...a.stopping.droppedMessages, ...lost];
  const next = setAgent(d, a.id, { status: "stopped", stopping: null, sessionLoaded: false });
  deliverStopped(d, next, dropped, turn, checkpointNote);
}

function deliverStopped(d: Draft, a: Agent, dropped: OutboxMessage[], turn: AgentTurn | null, checkpointNote: string | null = null): void {
  const parts = [`Agent 已停止${a.stopReason ? `（原因：${a.stopReason}）` : ""}。`];
  if (a.executionKind === "host") parts.push("电脑任务的工作文件保留。已经发出的系统操作可能已执行，未确认结果请先核实，停止不会撤销主机改动。");
  if (dropped.length > 0) parts.push(`这些消息没有发出去：\n${dropped.map((m) => `- ${clip(m.text, 500)}`).join("\n")}`);
  if (turn?.report) parts.push(`这一轮交过汇报（检查没做完）：\n${formatReport(turn.report, turn.reportFile)}`);
  if (checkpointNote) parts.push(checkpointNote);
  // 没有 Dot 的 Agent：改成给你的通知（m2-spec 6.2）。
  if (!a.dotId) {
    noteAgentUpdate(d, a, "agent_stopped", parts.join("\n"));
    return;
  }
  deliver(d, { dotId: a.dotId, kind: "agent_stopped", source: "platform", text: parts.join("\n"), attrs: agentAttrs(a), agentId: a.id });
}

export function lastTurn(d: Draft, agentId: string): AgentTurn | null {
  return d.find("agentTurns", { agentId }, { orderBy: "ordinal", desc: true, limit: 1 })[0] ?? null;
}

export const HOST_UNCONFIRMED = "电脑任务命令结果未确认：进程已退出，操作可能已经执行；续跑前核实实际状态，不自动重放。";

export function markUnconfirmedHostCommands(d: Draft, a: Agent): void {
  if (a.executionKind !== "host") return;
  for (const item of d.find("items", { agentId: a.id, type: "command", status: "in_progress" })) {
    d.put("items", { ...item, status: "failed", outputTail: [item.outputTail, HOST_UNCONFIRMED].filter(Boolean).join("\n"), updatedAt: d.now });
  }
}

// ---------- 进程意外退出（4.8） ----------

/** 进程没了的说法：本机进程意外退出用默认的；和服务器的连接断了换成 4.6 那段话（m7-spec 4.6、2.6）。 */
export interface ExitWording {
  /** Agent.failReason、这一轮 failure.message。 */
  failReason: string;
  /** 告诉 Dot 的那段话（后面照样拼上没送到的插话、这一轮交过的汇报）。 */
  dotText: string;
}

const LOCAL_EXIT: ExitWording = {
  failReason: "Agent 进程意外退出",
  dotText: "Agent 进程意外退出，已转为 failed。会话以后可以恢复：给它发消息即可。",
};

export function onUnexpectedExit(d: Draft, agentId: string, wording: ExitWording = LOCAL_EXIT): void {
  const a = must(d, "agents", agentId);
  markUnconfirmedHostCommands(d, a);
  const source = a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
  if (source) workflowTurnFinished(d, a, source, false);
  switch (a.status) {
    case "starting":
    case "running":
    case "waiting": {
      const turn = a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
      // 推进了队列、还没处理的插话（m4-spec 5.8）：进程没了，没送到。
      const lost = turn && turn.status === "running" ? (turn.queuedSteers ?? []) : [];
      if (turn && turn.status === "running") {
        const failed = d.put("agentTurns", {
          ...turn,
          status: "failed",
          completedAt: d.now,
          failure: { kind: "other", message: wording.failReason },
          ...(lost.length > 0 ? { queuedSteers: [] } : {}),
        });
        // 规则检查（m2-spec 5.4）：这一轮不经过 ingest 的 turn.terminal，这里照样计入同一个错误反复出现、连续失败的轮次，
        // 不然同一个 Agent 连着崩几次也不会有提醒。
        noteTurnOutcome(d, a.id, failed);
      }
      releaseLiveRequests(d, a.id, "Agent 进程已退出");
      // 还在开会话的（starting）：排着的、正在跑的 agent.start / ensure_session 取消，代次加一。不然执行器重试、
      // 或者断线时挂起的动作重新连上后照原代次重跑，给一个已经 failed 的 Agent 起新进程、重发简报（N1 复核 LIFE-1）。
      const bump = a.status === "starting";
      if (bump) cancelSessionOpens(d, a.id);
      queueRecoveryCheckpoint(d, a);
      const next = setAgent(d, a.id, {
        status: "failed",
        failReason: wording.failReason,
        sessionLoaded: false,
        ...(bump ? { generation: a.generation + 1 } : {}),
        ...(a.executionKind === "host" ? { briefSent: true, pendingIntent: null } : {}),
      });
      const report = turn?.report ? `\n这一轮交过汇报：\n${formatReport(turn.report, turn.reportFile)}` : "";
      const steers = lost.length > 0 ? `\n这些插话进了 Agent 的队列、还没被处理，没有送到：\n${lost.map((m) => `- ${clip(m.text, 300)}`).join("\n")}` : "";
      deliverToAgentDot(d, next, "agent_error", "platform", `${wording.dotText}${steers}${report}`);
      return;
    }
    case "finishing": {
      releaseLiveRequests(d, a.id, "Agent 进程已退出");
      const f = a.finishing;
      setAgent(d, a.id, { sessionLoaded: false, finishing: f ? { ...f, followupSkippedReason: f.followupSkippedReason ?? "进程退出，没有追问汇报" } : f });
      advanceFinishing(d, a.id);
      // 收尾走过了项目检查、交过 done 或 partial 汇报的：清空 errorStreak（m2-spec 5.4）。
      settleReportStreak(d, a.id);
      return;
    }
    case "stopping":
      setAgent(d, a.id, { sessionLoaded: false });
      continueStop(d, a.id);
      return;
    default:
      releaseLiveRequests(d, a.id, "Agent 进程已退出");
      setAgent(d, a.id, { sessionLoaded: false });
  }
}

/**
 * 取消这个 Agent 排着的、正在跑的开会话动作（agent.start、agent.ensure_session）。调用方同时给 starting 的 Agent 加代次：
 * 开会话的动作可能已经起了进程、结果还没回来，代次变了以后 process.started 当场结束它，迟到的结果按过期代次丢掉，
 * supervisor 的 open() 也不再起（N1 复核 LIFE-1）。
 */
function cancelSessionOpens(d: Draft, agentId: string): void {
  for (const rec of d.effects({ queueKey: `agent:${agentId}`, status: ["pending", "running"], type: ["agent.start", "agent.ensure_session"] })) d.cancelEffect(rec);
}

// ---------- 和服务器的连接断了（m7-spec 4.6 第 2 条） ----------

/** 断线时 Agent 落到了哪一类（machine.link 拿来写通知的数量）。 */
export type MachineLostOutcome = "stopped" | "stopping" | "idle" | "untouched";

/**
 * 和服务器的连接断了（m7-spec 4.6 第 2 条、2.6）：不管什么状态，先把 sessionLoaded 置成 false，再按状态处理。
 * - starting、running、waiting：照 onUnexpectedExit，原因换成 4.6 那段话；
 * - finishing：不等收尾，直接记失败、放出名额，告诉 Dot（带上这一轮交过的汇报）；已经排着的检查点照旧排着（4.6 第 5 条推迟），
 *   结果回来时 Agent 已不在收尾，results.ts 只记下提交；
 * - stopping：照现有分支，等重连确认（machine.cleaned 之后的 process.exited）后到 stopped；
 * - 空闲的：只改 sessionLoaded，告诉 Dot 下次发消息时重开。
 * 进程记录不改（4.6 第 3 条），写锁照旧不放。
 */
export function onMachineLost(d: Draft, agentId: string, machineName: string): MachineLostOutcome {
  const a0 = must(d, "agents", agentId);
  const wasLoaded = a0.sessionLoaded;
  const a = a0.sessionLoaded ? setAgent(d, a0.id, { sessionLoaded: false }) : a0;
  switch (a.status) {
    case "starting":
    case "running":
    case "waiting": {
      const why = `和服务器 ${machineName} 的连接断了，Agent 已停下。服务器上的进程要等重新连上后才能确认已清掉，这之前工作区的写锁不放。`;
      onUnexpectedExit(d, a.id, { failReason: why, dotText: `${why}会话以后可以恢复：重新连上后给它发消息即可。` });
      return "stopped";
    }
    case "finishing": {
      markUnconfirmedHostCommands(d, a);
      releaseLiveRequests(d, a.id, "和服务器的连接断了");
      const turn = a.finishing ? d.get("agentTurns", a.finishing.turnId) : a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
      if (turn) workflowTurnFinished(d, a, turn, false);
      const why = `和服务器 ${machineName} 的连接断了，收尾没做完`;
      if (turn && a.workOrderId && d.get("workOrders", a.workOrderId)?.managed) {
        const f = a.finishing;
        // 断线后只允许补拍原轮次的检查点。还在等命令结束时尚未排队，已排队的只等原回执。
        let id = f?.step === 2 ? f.checkpointEffectId : null;
        if (f?.step === 1 && a.workspaceId && isPlatformWorktree(d, a.workspaceId)) {
          id = f.checkpointEffectId ?? turn.recoveryCheckpointEffectId ?? queueTurnCheckpoint(d, turn, a.workspaceId);
        }
        if (f?.step === 4) {
          for (const rec of d.effects({ queueKey: `agent:${a.id}`, status: ["pending", "running"] })) {
            if ((rec.body.type === "scope_check.execute" && rec.effectId === f.scopeEffectId) ||
                (rec.body.type === "check_run.execute" && rec.body.payload.checkRunId === f.checkRunId)) cancelAgentEffect(d, rec);
          }
        }
        d.put("agentTurns", { ...turn, finishLost: true, ...(id ? { recoveryCheckpointEffectId: id, recoveryGeneration: a.generation } : {}) });
      }
      const next = setAgent(d, a.id, {
        status: "failed",
        failReason: why,
        finishing: null,
        ...(a.executionKind === "host" ? { briefSent: true, pendingIntent: null } : {}),
      });
      const report = turn?.report ? `\n这一轮交过汇报：\n${formatReport(turn.report, turn.reportFile)}` : "\n这一轮没有交汇报。";
      deliverToAgentDot(
        d,
        next,
        "agent_error",
        "platform",
        `${why}，Agent 已转为 failed，项目检查的结果不再等。服务器上的进程要等重新连上后才能确认已清掉，这之前工作区的写锁不放。${report}`,
        turn ? { turn: turn.id } : undefined,
      );
      return "stopped";
    }
    case "stopping":
      continueStop(d, a.id);
      return "stopping";
    default:
      if (!wasLoaded) return "untouched";
      releaseLiveRequests(d, a.id, "和服务器的连接断了");
      deliverToAgentDot(
        d,
        a,
        "platform_notice",
        "platform",
        `Agent「${oneLine(a.title, 120)}」（${a.id}）在服务器 ${machineName} 上的会话随连接断了，下次给它发消息时重开。`,
      );
      return "idle";
  }
}

// ---------- 任务单结束时归档（2.3） ----------

/** 任务单结束时，名下每个 Agent 落到了哪一步（取消任务单时拿来告诉 Dot）。 */
export interface WorkOrderAgentOutcome {
  agent: Agent;
  /** archived：已归档；stopping：正在停止，停下后归档（届时另有一条"Agent 已停止"）。 */
  outcome: "archived" | "stopping";
  /** 处理之前的状态。 */
  before: Agent["status"];
  /** 当场停下时没发出去的消息（只在 silentImmediateStop 时收集，不另投"Agent 已停止"）。 */
  dropped: OutboxMessage[];
}

export interface ArchiveWorkOrderOptions {
  reason?: string;
  /** 没有进程、当场就停下的不另投"Agent 已停止"，由调用方一并告诉 Dot（取消任务单用）。 */
  silentImmediateStop?: boolean;
}

export function archiveWorkOrderAgents(d: Draft, workOrderId: string, opt: ArchiveWorkOrderOptions = {}): WorkOrderAgentOutcome[] {
  const out: WorkOrderAgentOutcome[] = [];
  for (const a of d.find("agents", { workOrderId }, { orderBy: "createdAt" })) {
    if (a.status === "archived") continue;
    setAgent(d, a.id, { archivePending: true });
    let cur = must(d, "agents", a.id);
    let dropped: OutboxMessage[] = [];
    if (cur.status !== "archived" && ["starting", "running", "waiting", "finishing", "limited", "queued"].includes(cur.status)) {
      const outbox = cur.outbox;
      cur = stopAgent(d, cur.id, { by: "work_order", reason: opt.reason ?? "任务单已结束", silent: opt.silentImmediateStop });
      // 当场停下的（没有进程）在 setAgent 里已经归档了；停下时没发出去的消息交给调用方。
      if (cur.status === "archived" && opt.silentImmediateStop) dropped = outbox;
    }
    // stopping 的等确认停下后再归档；可以归档的状态在 setAgent 里已经归档了。
    out.push({ agent: cur, outcome: cur.status === "archived" ? "archived" : "stopping", before: a.status, dropped });
  }
  return out;
}

/** 授权代次作废时，启动中的执行也必须遵循同样的停止、归档流程。 */
export function stopRevokedExecutions(d: Draft, dotId: string): void {
  for (const order of d.find("workOrders", { dotId, status: WORK_ORDER_OPEN })) {
    if (order.managed?.agentId) archiveWorkOrderAgents(d, order.id, { reason: "原执行授权已失效", silentImmediateStop: true });
  }
}
