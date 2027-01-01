// SPDX-License-Identifier: GPL-3.0-or-later
// 动作结果（5.5）：执行器把每个动作的结果作为 effect.result 送回，决策函数按动作种类推进状态。
import {
  COMPACTION_TERMINAL,
  DEFAULT_DOC_RULES,
  EffectFailure,
  EffectResults,
  posixAbsPathProblem,
  redactUrlUserinfo,
  type Agent,
  type AgentTurn,
  type EffectBody,
  type EffectOf,
  type EffectResultOf,
  type EffectType,
} from "@opendots/contracts";
import { observeDeliveryHead, recordFailedChecks } from "./managed-delivery.ts";
import { markUnconfirmed, requestedTurn } from "../managed-repair.ts";
import { managedCheckpointProblem } from "./goals.ts";
import { workflowCaptureResult } from "./workflow.ts";
import { applyApprovalReview } from "./approval-review.ts";
import { workflowTurnFinished, updateWorkflowOperation } from "./workflow-state.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { afterRequestSettled } from "./ingest.ts";
import { onInfoRunResult } from "./info.ts";
import { clip, deliver, deliverToAgentDot, hasLiveProcesses, noSandboxResults, noSandboxWhere, noSandboxWhereOfWorkspace, notify, reject, setAgent } from "./helpers.ts";
import { advanceFinishing, continueStop, enterFinishing, finalizeStop } from "./lifecycle.ts";
import { failCompaction } from "./compaction.ts";
import { emptySystem, insertProject } from "./project.ts";
import { checkOccurrence, noteAgentError, settleReportStreak } from "../patrol.ts";
import { afterPrepare, beginInit, finishMerge, mergeChecksSkippedNoSandbox, retryMerge, tryApply, workspaceInitFailed } from "./workspace.ts";
import { runtimeEffectFailed } from "./runtime.ts";
import { machineEffectFailed } from "./machine.ts";
import { ROTATE_FAILED_PREFIX, noteDotHealthChange } from "./workorder-health.ts";
import { escapeEnvelope } from "../envelope.ts";

type H = Pick<HandlerMap, "effect.result">;

type Outcome = "succeeded" | "failed" | "cancelled";

interface ResultSchema {
  safeParse(v: unknown): { success: true; data: unknown } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
}

/** 一条动作结果在各个处理函数里的样子（info.ts 的 onInfoRunResult 也用它）。 */
export interface ResultCtx<T extends EffectType> {
  effectId: string;
  body: EffectOf<T>;
  outcome: Outcome;
  result: EffectResultOf<T> | null;
  error: string | null;
  failure: EffectFailure | null;
  note: (s: string) => void;
}

type Ctx<T extends EffectType> = ResultCtx<T>;

type ResultHandlers = { [T in EffectType]: (d: Draft, x: Ctx<T>) => void };

function failText(x: { error: string | null; failure: EffectFailure | null }): string {
  return x.failure?.message ?? x.error ?? "原因未知";
}

// ---------- Agent 的动作 ----------

function sessionStarted(d: Draft, x: Ctx<"agent.start"> | Ctx<"agent.ensure_session">, generation: number, agentId: string): void {
  const a = d.get("agents", agentId);
  if (!a) return x.note("Agent 不存在");
  if (a.generation !== generation) return x.note("过期的进程代次");
  if (x.outcome === "succeeded" && x.result) {
    const r = x.result as { nativeThreadId: string; headCommit?: string | null; environmentGeneration?: number };
    if (a.executionKind === "host" && (!a.hostEnvironment || a.hostEnvironment.state !== "ready" || r.environmentGeneration !== a.hostEnvironment.generation)) {
      const message = "电脑任务启动结果的工作环境代数不符，已拒绝恢复并结束进程";
      const turn = a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
      if (turn?.status === "running") d.put("agentTurns", { ...turn, status: "failed", completedAt: d.now, failure: { kind: "other", message } });
      setAgent(d, a.id, { status: "failed", sessionLoaded: false, failReason: message, nativeThreadId: null, nativeThreadEnvironmentGeneration: null, briefSent: true, pendingIntent: null });
      d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: a.id, reason: "config_mismatch" } });
      return x.note(message);
    }
    // 会话真开起来了：预先定下的编号可以恢复了（m4-spec 5.4）。
    const opened = a.nativeThreadPending ? { nativeThreadPending: false } : {};
    const patch = {
      nativeThreadId: r.nativeThreadId,
      sessionLoaded: true,
      ...(a.executionKind === "host" ? { nativeThreadEnvironmentGeneration: r.environmentGeneration! } : {}),
      startCommit: a.executionKind === "host" ? null : a.startCommit ?? r.headCommit ?? null,
      ...opened,
    };
    if (a.status === "stopping") {
      // 停止的时候刚好启动完：进程照样由停止流程结束。
      setAgent(d, a.id, { nativeThreadId: r.nativeThreadId, startCommit: patch.startCommit, ...(a.executionKind === "host" ? { nativeThreadEnvironmentGeneration: r.environmentGeneration! } : {}), ...opened });
      return;
    }
    if (!["starting", "running", "waiting", "finishing"].includes(a.status)) {
      // 结果到得晚，进程已经退出了（Agent 已经 failed 之类）：只记线程，不算进程在（不然之后的消息都会发给不存在的进程）。
      setAgent(d, a.id, { nativeThreadId: r.nativeThreadId, startCommit: patch.startCommit, ...(a.executionKind === "host" ? { nativeThreadEnvironmentGeneration: r.environmentGeneration! } : {}), ...opened });
      return x.note(`Agent 已经是 ${a.status}，进程不在了`);
    }
    setAgent(d, a.id, a.status === "starting" ? { ...patch, status: "running", briefSent: true } : patch);
    if (a.workspaceId && r.headCommit) observeDeliveryHead(d, a.workspaceId, r.headCommit);
    return;
  }
  if (a.executionKind === "host") setAgent(d, a.id, { briefSent: true, pendingIntent: null });
  if (x.outcome === "cancelled") return;
  if (a.executionKind === "host" && a.hostEnvironment && (x.failure?.failureKind === "environment_missing" || x.failure?.failureKind === "config_mismatch")) {
    setAgent(d, a.id, { hostEnvironment: { ...a.hostEnvironment, state: "missing", error: failText(x) }, sessionLoaded: false });
  }
  // Only an explicit refusal before the approved first turn was sent proves zero calls.
  // A missing token sample, ordinary launch failure or lost ACK never proves this.
  if (x.failure?.failureKind === "plan_not_sent" && x.body.type === "agent.start" &&
      a.workOrderId && !a.briefSent && a.currentTurnId === x.body.payload.turnId) {
    const managed = d.get("workOrders", a.workOrderId)?.managed;
    const turn = d.get("agentTurns", a.currentTurnId);
    if (managed?.planApproval && managed.agentId === a.id && !managed.recovery &&
        turn?.kind === "brief" && turn.agentId === a.id && turn.workOrderId === a.workOrderId &&
        turn.status === "running" && !turn.nativeTurnId && !turn.spend && !turn.reportedCost && !turn.costReview) {
      // Sequence zero still allows a later real usage record to supersede this receipt.
      d.put("agentTurns", { ...turn, spend: {
        seq: 0, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        cacheWrite1hTokens: 0, model: a.model, costUsd: 0, source: "measured", priceRef: "plan-not-sent", complete: true,
      } });
    }
  }
  // 启动失败（重试用尽）。
  if (a.status === "stopping") {
    setAgent(d, a.id, { sessionLoaded: false });
    continueStop(d, a.id);
    return;
  }
  if (a.status !== "starting") return x.note(`Agent 已经是 ${a.status}`);
  const turn = a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
  if (turn && turn.status === "running") {
    d.put("agentTurns", { ...turn, status: "failed", completedAt: d.now, failure: { kind: "other", message: failText(x) } });
  }
  if (turn) workflowTurnFinished(d, a, turn, false);
  const what = x.body.type === "agent.start" ? "启动" : "恢复会话";
  const next = setAgent(d, a.id, { status: "failed", failReason: `${what}失败：${failText(x)}`, sessionLoaded: false, pendingIntent: null, ...(a.executionKind === "host" ? { briefSent: true } : {}) });
  const lost = turn && turn.kind !== "brief" ? `\n这一轮要发的内容没有送达：\n${clip(turn.input, 3000)}` : "";
  deliverToAgentDot(d, next, "agent_error", "platform", `Agent ${what}失败：${failText(x)}${lost}`);
}

function steerResult(d: Draft, x: Ctx<"agent.steer">): void {
  const a = d.get("agents", x.body.payload.agentId);
  if (!a) return;
  if (x.outcome === "cancelled") return;
  const steered = x.outcome === "succeeded" && x.result?.steerResult === "steered";
  // 执行器可能把几次插话合并成一次，结果里的 outboxIds 是实际送出的全部。
  const ids = [...new Set([...(x.result?.outboxIds ?? []), ...(steered ? [] : x.body.payload.outboxIds)])];
  const idSet = new Set(ids);
  if (steered) {
    // Claude（after_tools）回 steered 只表示进了 SDK 的队列，模型还没看到（m4-spec 5.8）：记在这一轮上，
    // 轮次没结束进程就没了的，列为没送到。Codex 的插话当场送达，照旧。
    if (a.capabilities.turns.steering === "after_tools") {
      const turn = d.get("agentTurns", x.body.payload.turnId);
      const msgs = a.outbox.filter((m) => idSet.has(m.id));
      if (turn && turn.status === "running" && msgs.length > 0) d.put("agentTurns", { ...turn, queuedSteers: [...(turn.queuedSteers ?? []), ...msgs] });
    }
    // 送到了：从待发列表里拿掉，答案转为 resolved（D-155）。
    for (const rid of ids) {
      const r = d.get("requests", rid);
      if (r && r.status === "answered") d.put("requests", { ...r, status: "resolved", resolvedAt: d.now });
    }
    setAgent(d, a.id, {
      outbox: a.outbox.filter((m) => !idSet.has(m.id)),
      pendingAnswerRequestIds: a.pendingAnswerRequestIds.filter((id) => !idSet.has(id)),
    });
    return;
  }
  // no_active_turn / not_steerable / 失败：消息转为"存着"，这一轮收尾后发（4.9、D-121）。
  // 答案留在"待送答案"里；schedule 不会在同一轮里重复插话，收尾后开新一轮时附上。
  x.note(x.result?.steerResult ?? failText(x));
  setAgent(d, a.id, { outbox: a.outbox.map((m) => (idSet.has(m.id) ? { ...m, mode: "queue" as const } : m)) });
}

function sendResult(d: Draft, x: Ctx<"agent.send">): void {
  if (x.outcome !== "failed") return;
  const a = d.get("agents", x.body.payload.agentId);
  if (!a) return;
  const turn = d.get("agentTurns", x.body.payload.turnId);
  if (!turn || turn.status !== "running") return;
  d.put("agentTurns", { ...turn, status: "failed", completedAt: d.now, failure: { kind: "other", message: failText(x) } });
  workflowTurnFinished(d, a, turn, false);
  if (a.currentTurnId === turn.id && (a.status === "running" || a.status === "waiting")) {
    // 进程其实不在了（no_session）：记下来，下一次先恢复会话。
    const loaded = a.sessionLoaded && x.failure?.failureKind !== "no_session";
    const next = setAgent(d, a.id, { status: loaded || a.nativeThreadId ? "idle" : "failed", failReason: loaded || a.nativeThreadId ? null : failText(x), sessionLoaded: loaded });
    deliverToAgentDot(d, next, "agent_message_undelivered", "platform", `消息没有送到 Agent：${failText(x)}\n没送到的内容：\n${clip(turn.input, 3000)}`);
  }
}

function followupResult(d: Draft, x: Ctx<"agent.followup_report">): void {
  if (x.outcome === "succeeded") return;
  const a = d.get("agents", x.body.payload.agentId);
  const turn = d.get("agentTurns", x.body.payload.turnId);
  if (!a || !turn || turn.status !== "running" || a.currentTurnId !== turn.id) return;
  if (a.status !== "running" && a.status !== "waiting") return;
  d.put("agentTurns", { ...turn, status: "failed", completedAt: d.now, failure: { kind: "other", message: failText(x) } });
  enterFinishing(d, a.id, turn.id, "normal", null, `追问没有发出去：${failText(x)}`);
}

function respondResult(d: Draft, x: Ctx<"agent.respond">): void {
  const r = d.get("requests", x.body.payload.requestId);
  // 原生适配器可能先发 resolved 事件，再完成 agent.respond 动作。
  if (!r || (r.status !== "answered" && !(r.status === "resolved" && x.outcome === "succeeded" && r.answeredBy === "auto_review" && r.autoReview?.status === "denied"))) return;
  if (x.outcome === "succeeded" && r.status === "answered") {
    d.put("requests", { ...r, status: "resolved", resolvedAt: d.now });
  } else if (x.outcome !== "succeeded" && r.kind === "agent_question" && r.hasFullText) {
    // 没送到：提问保持 answered，下次开新一轮时附上（D-155）。
    d.put("requests", { ...r, responseCapability: "message" });
  } else if (x.outcome !== "succeeded") {
    d.put("requests", { ...r, status: "expired", responseCapability: "not_resumable", notResumableReason: `回复没有送到：${failText(x)}`, resolvedAt: d.now });
  }
  if (r.agentId) afterRequestSettled(d, r.agentId);
  // Codex 和基于 ACP 的原生拒绝没有理由字段；确认拒绝已送达且仍是同一会话后再反馈理由。
  const a = r.agentId ? d.get("agents", r.agentId) : null;
  if (x.outcome === "succeeded" && r.answeredBy === "auto_review" && r.autoReview?.status === "denied"
    && !d.effects({ effectId: x.effectId, status: ["succeeded", "failed"] }).length
    && a && (a.driver === "codex" || a.driver === "acp" || a.driver === "antigravity") && a.sessionLoaded && !a.interruptRequested
    && a.generation === r.generation && a.currentTurnId === r.turnId && ["waiting", "running"].includes(a.status)) {
    setAgent(d, a.id, { outbox: [...a.outbox, { id: d.newId("outbox"), from: "platform", mode: "steer", createdAt: d.now,
      text: `【平台自动审核拒绝】\n请求：${escapeEnvelope(r.title)}（${r.id}）\n理由：${escapeEnvelope(r.autoReview.reason)}` }] });
  }
}

function terminateResult(d: Draft, x: Ctx<"process.terminate">): void {
  const p = x.body.payload;
  if (p.ownerKind !== "agent") return;
  const a = d.get("agents", p.ownerId);
  if (!a) return;
  if (x.outcome === "succeeded" && a.status === "stopping" && !hasLiveProcesses(d, a.id)) {
    // 没有登记过的进程（比如还没 process.started 就停止了），这里推进停止流程。
    setAgent(d, a.id, { sessionLoaded: false });
    continueStop(d, a.id);
  }
}

function environmentResult(d: Draft, x: Ctx<"agent.environment.prepare"> | Ctx<"agent.environment.clean">): void {
  const p = x.body.payload;
  const a = d.get("agents", p.agentId);
  if (!a || a.executionKind !== "host" || !a.hostEnvironment) return x.note("不是电脑任务");
  const env = a.hostEnvironment;
  if (env.generation !== p.environmentGeneration || (x.result && x.result.environmentGeneration !== env.generation)) return x.note("过期的工作环境代数");
  const cleaning = x.body.type === "agent.environment.clean";
  if (env.state !== (cleaning ? "cleaning" : "preparing")) return x.note("工作环境已不在等待此动作");
  if (x.outcome === "succeeded") {
    setAgent(d, a.id, { hostEnvironment: { ...env, state: cleaning ? "cleaned" : "ready", error: null },
      ...(cleaning ? { nativeThreadId: null, nativeThreadEnvironmentGeneration: null, nativeThreadPending: false } : {}) });
  } else if (x.outcome === "failed") {
    const error = failText(x);
    const next = setAgent(d, a.id, { hostEnvironment: { ...env, state: cleaning ? "cleaning" : "missing", error },
      ...(!cleaning && a.status === "queued" ? { status: "failed", failReason: `电脑任务工作目录准备失败：${error}`, queuedReason: null, pendingIntent: null } : {}) });
    deliverToAgentDot(d, next, "agent_error", "platform", `电脑任务工作文件${cleaning ? "清理" : "准备"}失败：${error}`);
  }
}

function closeIdleResult(d: Draft, x: Ctx<"agent.close_idle">): void {
  const a = d.get("agents", x.body.payload.agentId);
  if (!a || a.generation !== x.body.payload.generation) return;
  if (x.outcome === "failed") {
    const next = setAgent(d, a.id, { failReason: `空闲会话挂起失败：${failText(x)}` });
    deliverToAgentDot(d, next, "agent_error", "platform", `空闲可写会话未能安全挂起，主机独占任务继续等待。请停止此 Agent 后重试：${failText(x)}`);
    return;
  }
  if (x.outcome !== "succeeded") return;
  // A completion alone cannot release the lease while any child is still alive.
  if (!hasLiveProcesses(d, a.id)) setAgent(d, a.id, { sessionLoaded: false });
}

// ---------- 工作区、检查点、检查 ----------

function createWorktreeResult(d: Draft, x: Ctx<"workspace.create_worktree">): void {
  const ws = d.get("workspaces", x.body.payload.workspaceId);
  if (!ws || ws.status !== "creating") return x.note("工作区不在 creating");
  if (x.outcome === "succeeded" && x.result) {
    d.update("workspaces", ws.id, { path: x.result.path, branch: x.result.branch });
    beginInit(d, ws.id);
    return;
  }
  workspaceInitFailed(d, ws.id, x.outcome === "cancelled" ? "已取消" : "创建失败", failText(x));
}

function initResult(d: Draft, x: Ctx<"workspace.init">): void {
  const cr = d.get("checkRuns", x.body.payload.checkRunId);
  const r = x.result;
  // 没有沙箱，初始化命令没跑（m4-spec 第 10 节）：初始化记为取消（结果写明没有沙箱），工作区照常建好；
  // 派活结果和 Agent 的任务简报里写明"没有跑初始化命令"（initSkippedNoSandbox）。
  const noSandbox = x.outcome === "succeeded" && r?.noSandbox === true;
  const status = noSandbox ? "cancelled" : x.outcome === "succeeded" && r ? r.status : x.outcome === "cancelled" ? "cancelled" : "failed";
  if (cr) d.put("checkRuns", { ...cr, status, results: noSandbox ? noSandboxResults(r?.results ?? [], "初始化", noSandboxWhereOfWorkspace(d, x.body.payload.workspaceId)) : (r?.results ?? cr.results), completedAt: d.now });
  const ws = d.get("workspaces", x.body.payload.workspaceId);
  if (!ws || ws.status !== "initializing" || ws.initCheckRunId !== x.body.payload.checkRunId) return x.note("工作区不在等这次初始化");
  if (status === "passed" || noSandbox) {
    d.update("workspaces", ws.id, { status: "ready", initFailReason: null });
    return;
  }
  if (status === "cancelled") return workspaceInitFailed(d, ws.id, "已取消", null);
  const failed = (r?.results ?? []).filter((x) => x.status !== "passed" && x.status !== "skipped");
  const summary = failed.map((f) => `【${f.name}：${f.status}${f.exitCode !== null ? `，退出码 ${f.exitCode}` : ""}】\n${f.outputTail}`).join("\n");
  workspaceInitFailed(d, ws.id, status === "timed_out" ? "初始化超时" : `初始化失败${r?.message ? `：${r.message}` : ""}`, summary || failText(x));
}

function removeResult(d: Draft, x: Ctx<"workspace.remove">): void {
  const ws = d.get("workspaces", x.body.payload.workspaceId);
  if (!ws || ws.status !== "removing") return;
  if (x.outcome === "succeeded") d.update("workspaces", ws.id, { status: "removed" });
  else {
    d.update("workspaces", ws.id, { status: "ready" });
    x.note(`清理失败：${failText(x)}`);
  }
}

function maybeConflictCheck(d: Draft, projectId: string): void {
  const active = d.find("workspaces", { projectId, kind: "worktree", status: ["initializing", "ready"] }).filter((w) => w.branch);
  if (active.length < 2) return;
  if (d.effects({ queueKey: `project:${projectId}`, status: ["pending"], type: ["conflict_check.execute"] }).length > 0) return;
  d.effect({ type: "conflict_check.execute", payload: { projectId } });
}

function currentCheckpoint(d: Draft, x: Ctx<"checkpoint.commit">, agent: Agent, turn: AgentTurn): boolean {
  const p = x.body.payload;
  if (agent.currentTurnId !== turn.id || turn.agentId !== agent.id || agent.workspaceId !== p.workspaceId ||
      turn.ordinal !== p.turnOrdinal || !agent.workOrderId || !d.get("workOrders", agent.workOrderId)?.managed) return false;
  const finishing = p.marker === "turn" && agent.status === "finishing" && agent.finishing?.turnId === turn.id &&
    agent.finishing.checkpointEffectId === x.effectId;
  const stopping = p.marker === "stop" && agent.status === "stopping" && agent.stopping?.checkpointEffectId === x.effectId;
  const recovering = turn.recoveryCheckpointEffectId === x.effectId &&
    (p.marker === "turn" ? turn.finishLost : turn.status === "interrupted" || turn.status === "failed") &&
    (["interrupted", "failed", "archived", "stopped"].includes(agent.status) ||
      (agent.status === "stopping" && agent.stopping?.checkpointEffectId === x.effectId));
  if (!finishing && !stopping && !recovering) return false;
  if (agent.machineId && (d.get("machines", agent.machineId)?.link.state !== "ready" ||
      managedCheckpointProblem(d, agent.id, p.workspaceId))) return false;
  // A loaded session may stay idle after a terminal turn. Lost sessions must
  // have drained their process trees before the checkpoint can attest to HEAD.
  if (!finishing && agent.sessionLoaded) return false;
  const processes = d.find("processes", { agentId: agent.id });
  if (recovering && agent.machineId && !processes.some(proc =>
      proc.ownerKind === "agent" && proc.machineId === agent.machineId &&
      proc.generation === (turn.recoveryGeneration ?? agent.generation))) return false;
  return !processes.some(proc =>
    proc.abandoned || (proc.status === "running" && (!agent.sessionLoaded || proc.ownerKind !== "agent" || proc.generation !== agent.generation)));
}

function checkpointResult(d: Draft, x: Ctx<"checkpoint.commit">): void {
  const p = x.body.payload;
  const turn = d.get("agentTurns", p.turnId);
  const r = x.outcome === "succeeded" ? x.result : null;
  // 崩溃后重放时提交已经做过（HEAD 带着这一轮的标记）：那次提交就是这一轮的检查点（5.5、6.2）。
  const commit = r ? (r.commit ?? (r.skipped === "already_committed" ? r.head : null)) : null;
  const notes: string[] = [];
  if (turn) {
    const agent = d.get("agents", p.agentId);
    // A later checkpoint supersedes any prior proof, including on failure.
    const next = { ...turn };
    delete next.checkpointUnchangedHead;
    delete next.pendingTurnCommit;
    if (turn.recoveryCheckpointEffectId === x.effectId) {
      delete next.recoveryCheckpointEffectId;
      delete next.recoveryGeneration;
    }
    // A late SHA is not proof of the current worktree. Preserve the raw effect
    // result in history but never use it to advance HEAD or remove artifacts.
    if (r && (turn.finishLost || turn.recoveryCheckpointEffectId) && agent?.machineId &&
        agent.workOrderId && d.get("workOrders", agent.workOrderId)?.managed && !currentCheckpoint(d, x, agent, turn)) {
      const reason = "原执行机、进程或工作区尚未核实，不能采信迟到的检查点";
      // The original checkpoint can finish while stop is still draining the
      // writer. This is only a candidate for the separate post-drain check.
      if (agent.status === "stopping" && agent.stopping && !agent.stopping.checkpointEffectId &&
          turn.recoveryCheckpointEffectId === x.effectId && p.marker === "turn" && commit && commit === r.head &&
          !r.excludedLarge.length && !r.excludedArtifacts.length && !managedCheckpointProblem(d, agent.id, p.workspaceId))
        next.pendingTurnCommit = commit;
      d.put("agentTurns", { ...next, checkpointError: reason });
      if (agent.status === "stopping" && agent.stopping?.checkpointEffectId === x.effectId)
        finalizeStop(d, agent.id, reason);
      return;
    }
    if (r) {
      // A clean index alone cannot rule out a commit made directly by the writer.
      if (agent && r.skipped === "no_changes" && !commit && r.head && !r.excludedLarge.length && !r.excludedArtifacts.length &&
          currentCheckpoint(d, x, agent, turn) &&
          (r.head === agent.startCommit || d.find("agentTurns", { agentId: agent.id }).some(t => t.ordinal < turn.ordinal && t.checkpointCommit === r.head))) {
        next.checkpointUnchangedHead = r.head;
      }
      d.put("agentTurns", { ...next, checkpointCommit: commit ?? turn.checkpointCommit, checkpointError: null });
      if (r.excludedLarge.length > 0) notes.push(`这些新文件超过大小上限，没有提交：\n${r.excludedLarge.slice(0, 50).join("\n")}`);
    } else {
      const err = x.outcome === "cancelled" ? "已取消" : failText(x);
      d.put("agentTurns", { ...next, checkpointError: err });
      notify(d, "checkpoint_failed", "检查点提交失败", `${agent?.title ?? p.agentId}：${err}。改动还在工作目录里。`, { dotId: agent?.dotId ?? null, agentId: p.agentId });
    }
  }
  if (r?.head) observeDeliveryHead(d, p.workspaceId, r.head);
  const removed = r?.artifactsRemoved ?? [];
  if (r && (r.excludedArtifacts.length > 0 || removed.length > 0)) {
    // 只去掉这次确认已经不算产物的条目，不整个替换：共享工作区上别的检查可能刚加了新的。
    const ws = d.get("workspaces", p.workspaceId);
    if (ws) d.update("workspaces", ws.id, { artifacts: [...new Set([...ws.artifacts.filter((f) => !removed.includes(f)), ...r.excludedArtifacts])] });
  }
  const a = d.get("agents", p.agentId);
  if (a && notes.length > 0) deliverToAgentDot(d, a, "platform_notice", "platform", notes.join("\n"), { turn: p.turnId });
  if (commit) {
    const ws = d.get("workspaces", p.workspaceId);
    if (ws) maybeConflictCheck(d, ws.projectId);
  }
  if (!a) return;
  if (p.marker === "turn" && a.status === "finishing" && a.finishing?.checkpointEffectId === x.effectId) {
    setAgent(d, a.id, { finishing: { ...a.finishing, step: 3 } });
    advanceFinishing(d, a.id);
    return;
  }
  if (a.status === "stopping" && a.stopping?.checkpointEffectId === x.effectId) {
    const note = r ? (commit ? `已做检查点提交 ${commit.slice(0, 12)}。` : null) : `检查点提交失败，改动还在工作目录里：${failText(x)}`;
    finalizeStop(d, a.id, note);
  }
}

function checkRunResult(d: Draft, x: Ctx<"check_run.execute">): void {
  const cr = d.get("checkRuns", x.body.payload.checkRunId);
  if (!cr) return;
  const r = x.result;
  // 没有沙箱，检查没跑（m4-spec 第 10 节）：记为取消，每条结果写"跳过：没有沙箱"，交给 Dot 的检查结果里写明。不在沙箱外跑。
  const noSandbox = x.outcome === "succeeded" && r?.noSandbox === true;
  const status = noSandbox ? "cancelled" : x.outcome === "succeeded" && r ? r.status : x.outcome === "cancelled" ? "cancelled" : "failed";
  const results =
    r?.results ??
    [{ commandConfigId: null, name: "项目检查", commandLine: "", status: "failed" as const, exitCode: null, durationMs: 0, outputTail: failText(x), outputFile: null }];
  const kept = noSandbox ? noSandboxResults(r?.results ?? [], "项目检查", noSandboxWhereOfWorkspace(d, cr.workspaceId)) : x.outcome === "cancelled" ? (r?.results ?? cr.results) : results;
  const a = cr.agentId ? d.get("agents", cr.agentId) : null;
  // 只读 Agent 的检查写不了工作区：跑之前和跑之后差出来的未跟踪文件只能是同一工作区里别的写入者写的，不算产物，
  // 也不进工作区的产物清单（不然它们会被检查点提交排除掉）。没跑的检查没有产物。
  const artifacts = a?.preset === "read_only" || noSandbox ? [] : (r?.artifacts ?? []);
  d.put("checkRuns", { ...cr, status, results: kept, artifacts, tree: status === "passed" ? (r?.tree ?? null) : null,
    headCommit: r?.headCommit, completedAt: d.now });
  if (r?.headCommit && cr.kind === "check" && a?.status === "finishing" && a.finishing?.checkRunId === cr.id)
    observeDeliveryHead(d, cr.workspaceId, r.headCommit);
  recordFailedChecks(d, cr.id);
  if (a?.status === "finishing" && a.finishing?.endKind === "normal" && a.finishing.checkRunId === cr.id &&
      cr.kind === "check" && status === "failed" && x.outcome === "succeeded" && r?.tree)
    d.failedRepairCheck = cr.id;
  if (artifacts.length > 0) {
    const ws = d.get("workspaces", cr.workspaceId);
    if (ws) d.update("workspaces", ws.id, { artifacts: [...new Set([...ws.artifacts, ...artifacts])] });
  }
  // 项目检查以同样的方式失败，也算同一个错误又出现了一次（m2-spec 5.4）。合并前的检查不挂在 Agent 的轮次上，不算。
  if (a && cr.kind === "check" && cr.turnId && (status === "failed" || status === "timed_out")) noteAgentError(d, a.id, checkOccurrence(kept));
  if (a && a.status === "finishing" && a.finishing?.checkRunId === cr.id) advanceFinishing(d, a.id);
}

function scopeResult(d: Draft, x: Ctx<"scope_check.execute">): void {
  const turn = d.get("agentTurns", x.body.payload.turnId);
  if (!turn) return;
  const scope = x.outcome === "succeeded" && x.result ? x.result : { declared: true, outOfScope: [], changed: [] };
  if (x.outcome !== "succeeded") x.note(`改动范围检查没做成：${failText(x)}`);
  d.put("agentTurns", { ...turn, scope });
  const a = d.get("agents", x.body.payload.agentId);
  if (a && a.status === "finishing" && a.finishing?.scopeEffectId === x.effectId) advanceFinishing(d, a.id);
}

function conflictResult(d: Draft, x: Ctx<"conflict_check.execute">): void {
  if (x.outcome !== "succeeded" || !x.result) return;
  const projectId = x.body.payload.projectId;
  const fresh = x.result.conflicts.filter((c) => !d.conflictReported(projectId, c.branchA, c.branchB, c.fingerprint));
  if (fresh.length === 0) return;
  d.emit({ type: "conflict_check.recorded", payload: { projectId, conflicts: fresh } });
  // 投给在这些分支上有 Agent 的 Dot；找不到的，投给绑定了这个项目的所有 Dot。
  const branches = new Set(fresh.flatMap((c) => [c.branchA, c.branchB]));
  const wsIds = d.find("workspaces", { projectId }).filter((w) => w.branch && branches.has(w.branch)).map((w) => w.id);
  // 没有 Dot 的 Agent 跳过（m2-spec 6.2）：不然 null 混进集合，下面"投给绑定项目的 Dot"的回退就不会触发。
  const dotIds = new Set(
    d
      .find("agents", { workspaceId: wsIds })
      .map((a) => a.dotId)
      .filter((id): id is string => id !== null),
  );
  if (dotIds.size === 0) for (const dot of d.find("dots", {})) if (dot.projectIds.includes(projectId)) dotIds.add(dot.id);
  const text = `冲突预检发现这些分支之间会冲突：\n${fresh.map((c) => `- ${c.branchA} ↔ ${c.branchB}：${c.files.slice(0, 20).join("、")}`).join("\n")}`;
  for (const dotId of dotIds) deliver(d, { dotId, kind: "conflict_warning", source: "platform", text, attrs: { project: projectId } });
}

// ---------- 合并（6.6） ----------

function mergeActive(d: Draft, mergeId: string, status: "preparing" | "checking" | "applying"): boolean {
  return d.get("merges", mergeId)?.status === status;
}

function mergeEffectFailed(d: Draft, mergeId: string, what: string, x: { outcome: Outcome; error: string | null; failure: EffectFailure | null }): void {
  finishMerge(d, mergeId, "failed", "merge_result", `合并失败（${what}）：${x.outcome === "cancelled" ? "已取消" : failText(x)}`);
}

function prepareResult(d: Draft, x: Ctx<"merge.prepare">): void {
  const id = x.body.payload.mergeId;
  if (!mergeActive(d, id, "preparing")) return x.note("合并不在 preparing");
  if (x.outcome !== "succeeded" || !x.result) return mergeEffectFailed(d, id, "准备", x);
  const r = x.result;
  if (r.conflicted) {
    d.update("merges", id, { conflictFiles: r.conflictFiles });
    finishMerge(
      d,
      id,
      "conflicted",
      "merge_conflict",
      `合并有冲突，没有合并。冲突文件：\n${r.conflictFiles.slice(0, 100).join("\n")}\n可以派一个集成 Agent 在新的 worktree 里解决，之后对集成分支重新请求合并。`,
    );
    return;
  }
  d.update("merges", id, { mergeCommit: r.mergeCommit, tree: r.tree, oldTarget: r.oldTarget, checkedOutAt: r.checkedOutAt, conflictFiles: [] });
  afterPrepare(d, id, r.skipCheck);
}

function mergeCheckResult(d: Draft, x: Ctx<"merge.check">): void {
  const id = x.body.payload.mergeId;
  const m = d.get("merges", id);
  if (m?.revokedAt) return x.note("合并批准已撤销");
  const cr = m?.checkRunId ? d.get("checkRuns", m.checkRunId) : null;
  const r = x.result;
  // 没有沙箱，检查没跑（m4-spec 第 10 节）：检查记为取消，合并等你点"不跑检查直接合并"。
  const noSandbox = x.outcome === "succeeded" && r?.noSandbox === true;
  const invalidTree = m?.approval && r && (r.status === "passed" || r.tree === null) &&
    (r.phase !== "check" || !r.tree || r.tree !== m.tree);
  const status = noSandbox ? "cancelled" : invalidTree ? "failed" : x.outcome === "succeeded" && r ? r.status : x.outcome === "cancelled" ? "cancelled" : "failed";
  const results = noSandbox ? noSandboxResults(r?.results ?? [], "合并检查", noSandboxWhere(d, m?.projectId)) : (r?.results ?? cr?.results ?? []);
  if (cr) d.put("checkRuns", { ...cr, status, results, tree: status === "passed" ? (m?.approval ? r?.tree ?? null : m?.tree ?? null) : null, completedAt: d.now });
  if (!m || m.status !== "checking") return x.note("合并不在 checking");
  if (noSandbox) return mergeChecksSkippedNoSandbox(d, id);
  if (invalidTree) return finishMerge(d, id, "check_failed", "merge_check_failed", "初始化或检查后的文件树与批准版本不一致，未合并");
  if (status === "passed") return tryApply(d, id);
  const lines = (r?.results ?? []).map((c) => `- ${c.name}：${c.status}${c.exitCode !== null ? `（退出码 ${c.exitCode}）` : ""}\n${clip(c.outputTail, 1500)}`);
  const phase = r?.phase === "init" ? "临时工作区初始化失败" : "项目检查没通过";
  finishMerge(d, id, "check_failed", "merge_check_failed", [`合并检查失败（${phase}），没有合并。`, ...lines, r ? "" : failText(x)].filter(Boolean).join("\n"));
}

function applyResult(d: Draft, x: Ctx<"merge.apply">): void {
  const id = x.body.payload.mergeId;
  if (!mergeActive(d, id, "applying")) return x.note("合并不在 applying");
  if (x.outcome !== "succeeded" || !x.result) {
    if (d.get("merges", id)?.approval)
      return finishMerge(d, id, "blocked", "merge_result", "合并未收到明确回执，请核对 Git 分支后再操作。" + failText(x));
    return mergeEffectFailed(d, id, "应用", x);
  }
  const r = x.result;
  const m = d.get("merges", id)!;
  switch (r.outcome) {
    case "merged": {
      d.update("merges", id, { mergeCommit: r.mergeCommit ?? m.mergeCommit });
      const cr = m.checkRunId ? d.get("checkRuns", m.checkRunId) : null;
      const check =
        m.checkSkip === "user_approved"
          ? "没有跑合并检查：本机没有沙箱，用户确认了不跑检查直接合并"
          : cr
            ? `合并检查：${cr.status}`
            : "没有跑合并检查（没有检查命令，或者文件树和检查通过的提交相同）";
      finishMerge(d, id, "merged", "merge_result", `已合并，合并提交 ${r.mergeCommit ?? m.mergeCommit ?? ""}。\n${check}`);
      return;
    }
    case "stale":
    case "head_moved":
      return retryMerge(d, id, r.message ?? r.outcome);
    case "dirty":
      if (m.approval) return finishMerge(d, id, "blocked", "merge_result", r.message ?? "合并结果待核实，请检查目标分支");
      if (r.message?.startsWith("target_busy:")) {
        // 应用时才发现目标分支所在的工作区有可写的 Agent（写锁被占）：不算"工作目录脏"，不打扰你（6.6 第 3 步）。
        finishMerge(d, id, "blocked", "target_branch_busy", `目标分支 ${m.targetBranch} 签出的工作区里有可写的 Agent 正在干活，没有合并。等它结束后再请求合并。`);
        return;
      }
      if (r.message?.startsWith("platform_lock:")) {
        // 平台上次在你的目录里快进时被中断（留下了锁文件，或者 HEAD 没变、工作目录却不干净，6.7）：不自动处理，
        // 通知你、附上差异，由你决定；Dot 那边说明情况，你处理完后再请求合并。
        const body = r.message.slice("platform_lock:".length).trim();
        notify(d, "platform_lock_file", "项目目录里有平台留下的锁文件", `${m.targetBranch} 所在的目录：${body}`, { dotId: m.dotId });
        finishMerge(
          d,
          id,
          "blocked",
          "merge_result",
          `目标分支 ${m.targetBranch} 所在的目录里有平台上次快进时中断留下的锁文件或改动，没有合并。已经通知用户检查处理，处理完后请重新请求合并。\n${clip(body, 1500)}`,
        );
        return;
      }
      notify(d, "merge_needs_clean_worktree", "合并前请先处理工作目录", `${m.targetBranch} 所在的工作目录有未提交的改动：${r.message ?? ""}`, { dotId: m.dotId });
      finishMerge(d, id, "blocked", "merge_result", `目标分支所在的工作目录有未提交的改动，没有合并。已经通知用户处理，处理完后请重新请求合并。${r.message ? `\n${r.message}` : ""}`);
      return;
  }
}

// ---------- 记忆仓库（m3-spec 3.3、8.2） ----------

/**
 * memory.commit、memory.repo.rebuild 的结果：成功时写回 committedRev、headOid，清掉 lastError；
 * 重试用尽还失败时记 lastError（网页记忆页显示"git 历史落后了：原因"），不影响 Dot。
 * committedRev 不往回改：重跑或者晚到的结果（比如清除泄露已经重建过）不会让它倒退。
 */
function memoryRepoResult(d: Draft, x: Ctx<"memory.commit"> | Ctx<"memory.repo.rebuild">): void {
  const repo = d.get("memoryRepos", x.body.payload.scope);
  if (!repo) return x.note("记忆仓库不存在");
  if (x.outcome === "succeeded" && x.result) {
    const r = x.result;
    if (r.committedRev < repo.committedRev) return x.note(`结果的版本 ${r.committedRev} 比已经记下的 ${repo.committedRev} 旧`);
    // 同一个版本、HEAD 却不同：提交是确定的（同样的写入写出同样的提交，补提交和重建也一样），只有写入的内容被改写过才会这样，
    // 也就是清除泄露重建了仓库、直接记下了新的 HEAD（m3-spec 3.7），而这个结果是在那之前算出来的、HEAD 已经不存在了。不改。
    if (r.committedRev === repo.committedRev && repo.headOid !== null && r.headOid !== repo.headOid) {
      return x.note(`结果的 HEAD 和已经记下的不同（版本都是 ${r.committedRev}），是清除泄露重建之前的结果`);
    }
    if (r.committedRev === repo.committedRev && r.headOid === repo.headOid && repo.lastError === null) return;
    d.update("memoryRepos", repo.id, { committedRev: r.committedRev, headOid: r.headOid, lastError: null });
    return;
  }
  if (x.outcome === "failed") d.update("memoryRepos", repo.id, { lastError: failText(x) });
}

// ---------- 其余 ----------

const HANDLE: ResultHandlers = {
  "approval.review": (d, x) => applyApprovalReview(d, x.body.payload.requestId, x.body.payload.requestHash, x.body.payload.policyHash,
    x.outcome === "succeeded" ? x.result : x.result ? { ...x.result, verdict: { decision: "deny", reason: x.error ?? "审核已取消，拒绝本次请求" } } : null, x.error),
  "workflow.capture_artifact": (d, x) => workflowCaptureResult(d, x.body.payload, x.outcome === "succeeded" ? x.result?.artifact ?? null : null, x.error),
  "agent.start": (d, x) => sessionStarted(d, x, x.body.payload.generation, x.body.payload.agentId),
  "agent.ensure_session": (d, x) => sessionStarted(d, x, x.body.payload.generation, x.body.payload.agentId),
  "agent.send": sendResult,
  "agent.steer": steerResult,
  "agent.interrupt": (d, x) => {
    if (x.outcome === "succeeded") return;
    const a = d.get("agents", x.body.payload.agentId);
    // 没中断成：这一轮照常跑完，"打断后发送"的消息收尾后发。
    if (a?.interruptRequested && a.currentTurnId === x.body.payload.turnId) setAgent(d, a.id, { interruptRequested: false });
  },
  "agent.respond": respondResult,
  "agent.followup_report": followupResult,
  "agent.close_idle": closeIdleResult,
  "agent.environment.prepare": environmentResult,
  "agent.environment.clean": environmentResult,
  "process.terminate": terminateResult,
  "workspace.create_worktree": createWorktreeResult,
  "workspace.init": initResult,
  "workspace.remove": removeResult,
  "checkpoint.commit": checkpointResult,
  "check_run.execute": checkRunResult,
  "scope_check.execute": scopeResult,
  "conflict_check.execute": conflictResult,
  "merge.prepare": prepareResult,
  "merge.check": mergeCheckResult,
  "merge.apply": applyResult,
  "dot.wake": () => {},
  // 信息搜集的结果归 D 块（handlers/info.ts）。
  "info.run": onInfoRunResult,
  "dot.session.rotate": (d, x) => {
    if (x.outcome === "succeeded") return;
    const dot = d.get("dots", x.body.payload.dotId);
    if (!dot || !dot.rotating || dot.currentSessionId !== x.body.payload.oldSessionId) return;
    const next = d.update("dots", dot.id, { rotating: false, status: "error", errorMessage: `${ROTATE_FAILED_PREFIX}：${failText(x)}` });
    notify(d, "dot_error", `${dot.name} 新开会话失败`, failText(x), { dotId: dot.id });
    // 专业 Dot 出错：告诉给它下过单的总 Dot（m2-spec 3.5）。
    noteDotHealthChange(d, dot, next);
  },
  "codex.windows_sandbox_setup": (d, x) => {
    const sys = d.system() ?? emptySystem(d);
    const ws = sys.codex.windowsSandbox;
    if (!ws) return;
    const readiness = x.result?.readiness ?? ws.readiness;
    const message = x.outcome === "succeeded" ? (x.result?.message ?? null) : failText(x);
    d.emit({
      type: "system.updated",
      payload: { ...sys, codex: { ...sys.codex, windowsSandbox: { ...ws, setupInProgress: false, readiness, probeMessage: message ?? ws.probeMessage } }, updatedAt: d.now },
    });
    // 初始化完成后重新做就绪检查（D-165）；失败时不探测，免得把失败原因冲掉。
    if (x.outcome === "succeeded") d.effect({ type: "system.probe", payload: {} });
  },
  "system.probe": () => {},
  // 里程碑 4（m4-spec 13.1）：检测、安装的结果由执行器另提交 runtime.probe_result、runtime.install_result（照 system.probe）。
  // 动作本身失败（执行器没能提交结果）时记在条目的状态上。
  "runtime.probe": (d, x) => {
    if (x.outcome === "failed") runtimeEffectFailed(d, "probe", x.body.payload.runtimeId, failText(x));
  },
  "runtime.install": (d, x) => {
    if (x.outcome === "failed") runtimeEffectFailed(d, "install", x.body.payload.runtimeId, failText(x));
  },
  // 里程碑 7（m7-spec 12.2）：机器的动作，结果由连接管理另提交平台内部的命令（照 runtime.probe）；动作本身失败时把原因记在机器上。
  "machine.probe": (d, x) => {
    if (x.outcome === "failed") machineEffectFailed(d, x.body.payload.machineId, x.body.payload.what === "host_key" ? "拿主机指纹" : "重新检测", failText(x));
  },
  "machine.connect": (d, x) => {
    const what = { connect: "连接", disconnect: "断开", reconnect: "重新连接" }[x.body.payload.action];
    if (x.outcome === "failed") machineEffectFailed(d, x.body.payload.machineId, what, failText(x));
  },
  "machine.install_sdk": (d, x) => {
    if (x.outcome === "failed") machineEffectFailed(d, x.body.payload.machineId, "装 Claude Agent SDK", failText(x));
  },
  "project.clone": projectCloneResult,
  "memory.commit": memoryRepoResult,
  "memory.repo.rebuild": memoryRepoResult,
  // 压缩（m3-spec 8.5）：处理函数自己提交 dot.compaction.fail 后正常返回；动作本身失败或被取消、压缩还没结束的，
  // 在这里记失败，免得 Dot 一直 compacting。紧急压缩失败照 7.9 进 context_full。
  "dot.compact": (d, x) => {
    if (x.outcome === "succeeded") return;
    const c = d.get("dotCompactions", x.body.payload.compactionId);
    if (!c || COMPACTION_TERMINAL.includes(c.status)) return;
    failCompaction(d, c, `压缩动作${x.outcome === "cancelled" ? "被取消" : "失败"}：${failText(x)}`, c.trigger === "emergency");
  },
};

// ---------- 在服务器上 clone（m7-spec 10.3） ----------

/**
 * clone 的结果：成功就照 project.create 登记成项目（rootPath 是助手在服务器上 realpath 过的；助手不可信，这里再核对一遍路径）。
 * 失败、被取消、clone 好了却登记不了（目录已经登记过、服务器已经删了），都发一条 project_clone 通知：目标目录没动，不自动重试。
 */
function projectCloneResult(d: Draft, x: Ctx<"project.clone">): void {
  const { machineId, url, targetPath, branch, name } = x.body.payload;
  const m = d.get("machines", machineId);
  const where = `服务器 ${m?.name ?? machineId}`;
  const shownUrl = clip(redactUrlUserinfo(url), 200);
  const fail = (title: string, body: string): void => {
    notify(d, "project_clone", title, body);
    x.note(title);
  };
  if (x.outcome !== "succeeded" || !x.result) {
    const why = x.outcome === "cancelled" ? "clone 被取消了" : clip(failText(x), 2000);
    fail(
      `在${where} 上 clone ${shownUrl} 没成`,
      `${why}\n\n目标目录 ${targetPath} 没动；OpenDots 建的临时目录已经删掉（断线时由服务器那头删，来不及删的下次连上时删）。不会自动重试，要的话再发一次。`,
    );
    return;
  }
  const rootPath = x.result.rootPath;
  if (!m) {
    fail(`在${where} 上 clone 好了，但服务器已经删了`, `仓库已经 clone 到服务器上的 ${rootPath}，没有登记成项目。`);
    return;
  }
  const problem = posixAbsPathProblem(rootPath);
  if (problem || rootPath === "/") {
    fail(`在${where} 上 clone 好了，但服务器报的目录不合格`, `服务器报的目录：${clip(rootPath, 300)}（${problem ?? "不能是 /"}）。没有登记成项目，请在项目页手动登记。`);
    return;
  }
  if (d.find("projects", { machineId, rootPath }).length > 0) {
    fail(`在${where} 上 clone 好了，但 ${rootPath} 已经登记过`, `仓库已经 clone 到 ${rootPath}，这个目录已经是一个项目，没有重复登记。`);
    return;
  }
  const ids = insertProject(d, {
    name,
    rootPath,
    description: "",
    docRules: DEFAULT_DOC_RULES,
    copyIgnoredFiles: [],
    isGitRepo: true,
    defaultBranch: x.result.defaultBranch ?? branch ?? "main",
    machineId,
  });
  x.note(`登记成项目 ${ids.projectId}`);
}

export const resultHandlers: H = {
  "effect.result"(d, cmd) {
    const p = cmd.body.payload;
    const rec = d.effects({ effectId: p.effectId, status: ["pending", "running", "succeeded", "failed", "cancelled"] })[0];
    const notes: string[] = [];
    if (!rec) {
      d.emit({ type: "effect.settled", payload: { effectId: p.effectId, effectType: p.effectType, outcome: p.outcome, note: "不认识的动作" } });
      return;
    }
    const body = rec.body as EffectBody;
    if (body.type === "approval.review" && cmd.actor !== "executor") reject("forbidden", "自动审核结果只能由平台动作执行器提交");
    let outcome = p.outcome;
    let result: unknown = null;
    let error = p.error;
    // 被取消的动作也可能带回部分结果（比如被结束的检查记下的检查产物，4.5 第 4 步），一并收下。
    const cancelledEvidence = outcome === "cancelled" && cmd.actor === "executor" && requestedTurn(body)
      ? EffectFailure.safeParse(p.result).data : undefined;
    const unsent = cancelledEvidence?.failureKind === "managed_not_sent" ? cancelledEvidence : null;
    if (outcome === "succeeded" || (outcome === "cancelled" && p.result != null && !unsent)) {
      // 结果按动作类型校验；格式不对的按失败处理，免得后面读到缺字段的结果（5.5）。
      const parsed = (EffectResults[body.type] as unknown as ResultSchema).safeParse(p.result ?? {});
      if (parsed.success) result = parsed.data;
      else {
        const why = parsed.error.issues.map((i) => `${i.path.map(String).join(".") || "(根)"} ${i.message}`).join("；");
        if (outcome === "succeeded") {
          outcome = "failed";
          error = `动作结果格式不对：${why}`;
          notes.push(error);
        } else notes.push(`取消时带回的结果格式不对，没有用：${why}`);
      }
    }
    const failure = outcome === "failed" ? (EffectFailure.safeParse(p.result).data ?? null) : unsent;
    if (failure?.failureKind === "managed_not_sent" && (cmd.actor !== "executor" || !requestedTurn(body)))
      reject("forbidden", "未发凭据只能由原执行动作提交");
    const ctx = {
      effectId: rec.effectId,
      body,
      outcome,
      result,
      error,
      failure,
      note: (s: string) => notes.push(s),
    };
    const unknownAgent = ["workflow_outcome_unknown", "managed_not_sent"].includes(failure?.failureKind ?? "") && body.type.startsWith("agent.") && "agentId" in body.payload && typeof body.payload.agentId === "string" ? d.get("agents", body.payload.agentId) : null;
    const lostTurn = requestedTurn(body);
    if (unknownAgent && failure?.failureKind === "managed_not_sent" && lostTurn) {
      const turn = d.get("agentTurns", lostTurn);
      if (turn && unknownAgent.currentTurnId === lostTurn && turn.agentId === unknownAgent.id && !turn.nativeTurnId && !turn.spend && !turn.reportedCost && !turn.costReview)
        d.put("agentTurns", { ...turn, spend: { seq: 0, requests: 0, inputTokens: 0, outputTokens: 0,
          cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: unknownAgent.model,
          costUsd: 0, source: "measured", priceRef: "managed-not-sent", complete: true } });
    }
    const managed = !!unknownAgent?.workOrderId && !!d.get("workOrders", unknownAgent.workOrderId)?.managed;
    if (managed && lostTurn && unknownAgent?.currentTurnId !== lostTurn) {
      notes.push("忽略其他轮次的迟到异常");
    } else if (managed && lostTurn && unknownAgent && ["stopping", "stopped", "archived"].includes(unknownAgent.status)) {
      markUnconfirmed(d, unknownAgent, lostTurn, rec.effectId, failure?.failureKind === "managed_not_sent");
      notes.push("保留原停止和归档流程，轮次待核实");
    } else if (unknownAgent && ((unknownAgent.workflowId && unknownAgent.workflowOperationId) || (managed && lostTurn))) {
      if (managed && lostTurn) markUnconfirmed(d, unknownAgent, lostTurn, rec.effectId, failure?.failureKind === "managed_not_sent");
      const turn = unknownAgent.currentTurnId ? d.get("agentTurns", unknownAgent.currentTurnId) : null;
      if (turn?.status === "running") d.put("agentTurns", { ...turn, status: "failed", completedAt: d.now, failure: { kind: "other", message: failure?.failureKind === "managed_not_sent" ? "明确未发，等待已结束；不自动重试" : "模型可能已接受操作，结果未确认；不自动重试" } });
      if (turn && managed && unknownAgent.status === "finishing") {
        // A terminal event may precede the RPC reply. Keep the checkpoint, but never accept incomplete checks.
        const checkpoint = unknownAgent.finishing?.step === 2 && unknownAgent.finishing.checkpointEffectId;
        d.put("agentTurns", { ...d.get("agentTurns", turn.id)!, finishLost: true,
          ...(checkpoint && { recoveryCheckpointEffectId: checkpoint, recoveryGeneration: unknownAgent.generation }) });
      }
      if (unknownAgent.workflowId && unknownAgent.workflowOperationId) updateWorkflowOperation(d, unknownAgent.workflowId, unknownAgent.workflowOperationId, { status: "uncertain" }, { state: "blocked", error: failure?.message ?? error ?? "模型操作结果未确认" });
      setAgent(d, unknownAgent.id, { status: "failed", finishing: null, sessionLoaded: false, briefSent: true, pendingIntent: null, outbox: [], pendingAnswerRequestIds: [], failReason: failure?.message ?? error ?? "模型操作结果未确认" });
      d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: unknownAgent.id, reason: "stop" } });
      notes.push("模型操作结果未知，已保留轮次证据并阻止自动重放");
    } else (HANDLE[body.type] as (d: Draft, x: typeof ctx) => void)(d, ctx);
    // 收尾往下走了（检查点提交、项目检查有了结果）：交回 done 或 partial 汇报的，清空 errorStreak（m2-spec 5.4）。
    const agentId = (body.payload as { agentId?: unknown }).agentId;
    if (typeof agentId === "string") settleReportStreak(d, agentId);
    d.emit({ type: "effect.settled", payload: { effectId: rec.effectId, effectType: body.type, outcome, note: notes.length ? notes.join("；") : (error ?? null) } });
  },
};
