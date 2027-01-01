// SPDX-License-Identifier: GPL-3.0-or-later
// 适配器事件入库（4.3、4.4、4.8）：agent.event.ingest。
import type { Agent, AgentEvent, Item } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { agentAttrs, clip, deliver, deliverToAgentDot, ensureAccount, lastLines, must, newRequest, releaseLiveRequests, setAgent } from "./helpers.ts";
import { advanceFinishing, enterFinishing } from "./lifecycle.ts";
import { answerFormatText, questionsOf } from "./questions.ts";
import { noteNewItem, noteTurnOutcome, settleReportStreak } from "../patrol.ts";
import { escapeEnvelope } from "../envelope.ts";

type H = Pick<HandlerMap, "agent.event.ingest">;

function skip(d: Draft, objectId: string, reason: string): void {
  d.emit({ type: "timer.skipped", payload: { commandType: "agent.event.ingest", objectId, reason } });
}

function nextItemOrdinal(d: Draft, agentId: string): number {
  const last = d.find("items", { agentId }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
  return last ? last.ordinal + 1 : 0;
}

/** 还有没有在等的阻塞式请求（审批、阻塞式提问）。 */
function hasBlockingPending(d: Draft, agentId: string): boolean {
  const a = d.get("agents", agentId);
  // 只算当前进程这一代的：换过进程之后，上一代的请求已经没有人在等（4.3）。
  return d
    .find("requests", { agentId, status: ["pending", "answered"], responseCapability: "live" })
    .some((r) => r.isBlocking && (!a || r.generation === null || r.generation === a.generation));
}

export function afterRequestSettled(d: Draft, agentId: string): void {
  const a = d.get("agents", agentId);
  if (a && a.status === "waiting" && !hasBlockingPending(d, agentId)) setAgent(d, agentId, { status: "running" });
}

function onItem(d: Draft, a: Agent, turnId: string | null, it: Extract<AgentEvent, { type: "item.updated" }>["item"]): void {
  const prev = d.get("items", it.id);
  const output = it.output;
  const item: Item = {
    id: it.id,
    agentId: a.id,
    turnId: prev?.turnId ?? turnId ?? a.currentTurnId,
    ordinal: prev?.ordinal ?? nextItemOrdinal(d, a.id),
    type: it.type,
    status: it.status,
    nativeId: it.nativeId,
    text: it.text ?? prev?.text ?? null,
    command: it.command ?? prev?.command ?? null,
    cwd: it.cwd ?? prev?.cwd ?? null,
    exitCode: it.exitCode ?? prev?.exitCode ?? null,
    outputTail: output !== null ? lastLines(output, 50) : (prev?.outputTail ?? null),
    outputFile: it.outputFile ?? prev?.outputFile ?? null,
    files: it.files ?? prev?.files ?? null,
    requestId: it.requestId ?? prev?.requestId ?? null,
    createdAt: prev?.createdAt ?? d.now,
    updatedAt: d.now,
    tool: it.tool ?? prev?.tool ?? null,
  };
  d.put("items", item);
  // 第一次出现时算工具调用次数和命令连跑（m2-spec 5.2、5.4）。
  if (!prev) noteNewItem(d, a, item);
  if (it.type === "assistant_message" && it.status === "completed" && it.text) {
    const t = item.turnId ? d.get("agentTurns", item.turnId) : null;
    if (t) d.put("agentTurns", { ...t, lastAgentMessage: it.text });
    // Agent 的中间消息：攒着，等 Dot 因为别的原因被唤醒时一起送进去（D-29、D-146）。
    // 没有 Dot 的 Agent 丢掉：中间消息你在时间线上能看到（m2-spec 6.2）。
    if (a.dotId) deliver(d, { dotId: a.dotId, kind: "interim", source: "agent", text: clip(it.text, 4000), attrs: agentAttrs(a), agentId: a.id, held: true });
  }
  if (it.type === "command" && it.status !== "in_progress" && a.status === "finishing" && a.finishing?.step === 1) {
    advanceFinishing(d, a.id);
  }
}

function onRequest(d: Draft, a: Agent, turnId: string | null, r: Extract<AgentEvent, { type: "request.updated" }>["request"]): void {
  const prev = d.get("requests", r.id);
  if (r.nativeReview && r.kind === "agent_approval" && r.status === "resolved") {
    // 原生工具结果已返回执行器；只落审计，不重复审批或补发工具答复。
    if (prev || !turnId || turnId !== a.currentTurnId || !a.sessionLoaded || a.interruptRequested || !["running", "waiting"].includes(a.status)) return;
    const turn = d.get("agentTurns", turnId);
    if (!turn || turn.agentId !== a.id || turn.status !== "running") return;
    const review = r.nativeReview;
    if (review.source !== "platform" && review.source !== `native_${a.driver}`) return;
    if (review.source === "platform" && review.decision !== "deny") return;
    const reason = review.reason.trim().slice(0, 2000);
    const req = newRequest(d, {
      id: r.id, kind: "agent_approval", status: "resolved", responseCapability: "not_resumable",
      agentId: a.id, dotId: a.dotId, turnId, generation: a.generation,
      nativeMethod: r.nativeMethod, nativeParams: r.nativeParams, title: r.title, body: r.body,
      hasFullText: r.hasFullText, isBlocking: false, options: [],
      data: { itemNativeId: r.itemNativeId, nativeReview: true },
      response: { decision: review.decision, reason }, answeredBy: "auto_review", answeredAt: d.now, resolvedAt: d.now,
    });
    d.put("requests", { ...req, autoReview: {
      source: review.source, status: review.decision === "allow_once" ? "allowed" : "denied", model: null,
      policyHash: "native-v1", requestHash: r.id, requestedAt: d.now, startedAt: null, completedAt: d.now,
      workOrderId: a.workOrderId, reason, usage: null,
    } });
    // Codex v2 的拒绝应答没有理由字段；原生已完成拒绝后给当前会话补发一次理由。
    if (a.driver === "codex" && review.decision === "deny") {
      setAgent(d, a.id, { outbox: [...a.outbox, { id: d.newId("outbox"), from: "platform", mode: "steer", createdAt: d.now,
        text: `【平台自动审核拒绝】\n请求：${escapeEnvelope(r.title)}（${r.id}）\n理由：${escapeEnvelope(reason)}` }] });
    }
    return;
  }
  if (!prev) {
    if (r.status !== "pending") return;
    const req = newRequest(d, {
      id: r.id,
      kind: r.kind,
      responseCapability: "live",
      agentId: a.id,
      dotId: a.dotId,
      turnId: turnId ?? a.currentTurnId,
      generation: a.generation,
      nativeMethod: r.nativeMethod,
      nativeParams: r.nativeParams,
      title: r.title,
      body: r.body,
      hasFullText: r.hasFullText,
      isBlocking: r.kind === "agent_approval" ? true : r.isBlocking,
      options: r.options,
      data: { grantsNetwork: r.grantsNetwork, itemNativeId: r.itemNativeId },
    });
    if (req.isBlocking && a.status === "running") setAgent(d, a.id, { status: "waiting" });
    // 没有 Dot 的 Agent：提问照旧进收件箱（Request.dotId 为空），不投递（m2-spec 6.2）。
    if (req.kind === "agent_question" && a.dotId) {
      const opts = req.options.length ? `\n选项：${req.options.map((o) => `${o.id}=${o.label}`).join("，")}` : "";
      // 一次问几个问题的（m4-spec 5.7）：写明按 q0、q1… 编号分别回答。
      const count = questionsOf(req).length;
      const how = count > 1 ? `用 agent_answer 回答。${answerFormatText(count)}\nrequestId=${req.id}` : `用 agent_answer 回答，requestId=${req.id}`;
      deliver(d, {
        dotId: a.dotId,
        kind: "agent_question",
        source: "agent",
        text: `${req.body}${opts}\n（${how}）`,
        attrs: agentAttrs(a, { request: req.id }),
        agentId: a.id,
      });
    }
    return;
  }
  if (r.status === "resolved" && (prev.status === "pending" || prev.status === "answered")) {
    d.put("requests", { ...prev, status: "resolved", resolvedAt: d.now });
  } else if (r.status === "expired" && prev.status === "pending" && prev.responseCapability === "live") {
    if (prev.kind === "agent_question" && prev.hasFullText) d.put("requests", { ...prev, responseCapability: "message" });
    else d.put("requests", { ...prev, status: "expired", responseCapability: "not_resumable", notResumableReason: "Agent 已不再等待", resolvedAt: d.now });
  } else {
    d.put("requests", prev);
  }
  afterRequestSettled(d, a.id);
}

function onTurnTerminal(d: Draft, a: Agent, ev: Extract<AgentEvent, { type: "turn.terminal" }>): void {
  const turn = d.get("agentTurns", ev.turnId);
  if (!turn) return skip(d, ev.turnId, "不认识的轮次");
  if (turn.status !== "running") return skip(d, ev.turnId, "这一轮已经结束");
  const failure = ev.failure;
  // 进了队列的插话（m4-spec 5.8）：runner 等推进去的都处理完才结束这一轮，被中断停下的它自己说明，这里清空。
  const steers = turn.queuedSteers?.length ? { queuedSteers: [] } : {};
  d.put("agentTurns", { ...turn, status: ev.status, completedAt: d.now, nativeTurnId: ev.nativeTurnId ?? turn.nativeTurnId, failure,
    ...(ev.nativeTurnId && { recoveryNative: { nativeTurnId: ev.nativeTurnId, status: ev.status, generation: a.generation, at: d.now } }), ...steers });
  if (a.status === "stopping") return; // 由停止流程处理（4.5）
  if (a.currentTurnId !== turn.id) return;
  releaseLiveRequests(d, a.id, "这一轮已结束", turn.id);
  // 规则检查（m2-spec 5.4）：同一个错误反复出现、连续失败的轮次。
  noteTurnOutcome(d, a.id, d.get("agentTurns", turn.id)!);
  const endKind = a.interruptRequested
    ? "interrupt"
    : ev.status === "completed"
      ? "normal"
      : failure?.kind === "usage_limit"
        ? "usage_limit"
        : "failure";
  d.put("agentTurns", { ...d.get("agentTurns", turn.id)!, endKind });
  enterFinishing(d, a.id, turn.id, endKind, failure?.message ?? null);
}

export const ingestHandlers: H = {
  "agent.event.ingest"(d, cmd) {
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    // A delayed terminal may only add evidence to its original recovery record. Never enter finishing or reactivate.
    if (p.event.type === "turn.terminal") {
      const ev = p.event;
      const turn = d.get("agentTurns", ev.turnId);
      const m = turn?.workOrderId ? d.get("workOrders", turn.workOrderId)?.managed : undefined;
      const recovery = m?.recovery;
      if (turn && recovery?.turnId === turn.id && turn.agentId === a.id &&
          (recovery.generation ?? a.generation) === p.generation && ev.nativeTurnId) {
        const prior = turn.recoveryNative;
        const conflict = !!recovery.notSent || !!prior && (prior.nativeTurnId !== ev.nativeTurnId || prior.status !== ev.status) ||
          !!turn.nativeTurnId && turn.nativeTurnId !== ev.nativeTurnId;
        d.put("agentTurns", { ...turn, nativeTurnId: turn.nativeTurnId ?? ev.nativeTurnId, recoveryNative: {
          nativeTurnId: ev.nativeTurnId, status: ev.status, generation: p.generation, at: d.now,
          ...((conflict || prior?.conflict) && { conflict: true }),
        } });
        if (conflict && m) d.update("workOrders", turn.workOrderId!, { managed: { ...m,
          recovery: { ...recovery, confirmedAt: undefined, notSent: undefined, conclusion: undefined },
        }, updatedAt: d.now });
        return;
      }
    }
    if (p.generation !== a.generation) return skip(d, a.id, `过期的进程代次 ${p.generation}`);
    const before = d.eventCount;
    applyEvent(d, a, p.event);
    // 交回 done 或 partial 的汇报、这一轮收尾过了项目检查：清空 errorStreak（m2-spec 5.4）。
    settleReportStreak(d, a.id);
    // 什么都没变（比如不认识的请求结束了）：也要有一个事件，命令才算受理。
    if (d.eventCount === before) skip(d, a.id, `${p.event.type} 没有引起变化`);
  },
};

function applyEvent(d: Draft, a: Agent, ev: AgentEvent): void {
    switch (ev.type) {
      case "session.updated": {
        if (ev.status !== "ready") return skip(d, a.id, "会话退出由 process.exited 处理");
        if (ev.sandboxMatches === false) {
          // 沙箱核对不一致：关闭会话，Agent 转为 failed（4.4）。
          d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: a.id, reason: "config_mismatch" } });
          const next = setAgent(d, a.id, { status: "failed", failReason: "沙箱核对不一致", sessionLoaded: false });
          deliverToAgentDot(d, next, "agent_error", "platform", `Agent 的沙箱和预期不一致，已关闭：${ev.message ?? ""}`);
          return;
        }
        // 远端 Claude 以这一代会话的实际认证为准，旧驱动没给就不计美元。
        const remote = a.driver === "claude" && !!d.get("agentRuntimes", a.runtimeId)?.machineId;
        const source = ev.costSource === "agent_reported" || ev.costSource === "unmetered" ? ev.costSource : "unknown_auth";
        const turn = remote && a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
        if (turn?.status === "running" && turn.reportedCost) {
          d.put("agentTurns", { ...turn, reportedCost: { ...turn.reportedCost, source } });
        }
        setAgent(d, a.id, {
          nativeThreadId: ev.nativeThreadId ?? a.nativeThreadId, sessionLoaded: true,
          ...(a.nativeThreadPending ? { nativeThreadPending: false } : {}),
          ...(remote ? { remoteCostSource: source } : {}),
        });
        return;
      }
      case "turn.updated": {
        const turn = d.get("agentTurns", ev.turnId);
        if (!turn) return skip(d, ev.turnId, "不认识的轮次");
        d.put("agentTurns", { ...turn, nativeTurnId: ev.nativeTurnId ?? turn.nativeTurnId });
        // 附在这一轮前面的答案，这一轮开始了就算送达（D-155）。
        for (const rid of turn.answerRequestIds) {
          const r = d.get("requests", rid);
          if (r && r.status === "answered") d.put("requests", { ...r, status: "resolved", resolvedAt: d.now });
        }
        if (a.currentTurnId === turn.id) {
          const patch = { briefSent: true, pendingIntent: null };
          setAgent(d, a.id, a.status === "starting" ? { ...patch, status: "running" } : patch);
        }
        return;
      }
      case "turn.terminal":
        return onTurnTerminal(d, a, ev);
      case "item.updated":
        return onItem(d, a, ev.turnId, ev.item);
      case "request.updated":
        return onRequest(d, a, ev.turnId, ev.request);
      case "usage.updated": {
        const cost = ev.costUsd != null && Number.isFinite(ev.costUsd) && ev.costUsd >= 0 ? ev.costUsd : null;
        const turn = cost !== null && a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
        if (cost !== null && turn?.status === "running" && turn.reportedCost) {
          // 读数和 Agent 同一条命令落盘。累计值回退时按新计数器处理，不能从下一轮的 Agent 快照倒推终值。
          const r = turn.reportedCost;
          const startUsd = cost < r.startUsd ? 0 : r.startUsd;
          d.put("agentTurns", { ...turn, reportedCost: { ...r, startUsd, lastUsd: cost > startUsd ? cost : null } });
        }
        setAgent(d, a.id, {
          usage: { contextTokens: ev.contextTokens, totalTokens: ev.totalTokens, window: ev.window, isEstimate: ev.isEstimate },
          // 外部智能体自己估算的会话累计花费（Claude，m4-spec 5.8）：没给的不动。
          ...(cost !== null ? { costUsd: cost } : {}),
        });
        return;
      }
      case "account.updated": {
        const acc = ensureAccount(d, a);
        d.put("accounts", { ...acc, lastSnapshot: { usedPercent: ev.usedPercent, resetsAt: ev.resetsAt, at: d.now, raw: ev.raw }, updatedAt: d.now });
        return;
      }
      case "limit.reached": {
        // 真正受限（D-156）：账号的"受限到几点"取较晚的一个；这个 Agent 本身等这一轮结束。
        const acc = ensureAccount(d, a);
        const until = ev.resetsAt && ev.resetsAt > d.now ? ev.resetsAt : null;
        const limitedUntil = until && (!acc.limitedUntil || acc.limitedUntil < until) ? until : acc.limitedUntil;
        d.put("accounts", {
          ...acc,
          limitedUntil,
          ...(until && until === limitedUntil && { limitObservation: {
            at: d.now, loginGeneration: d.get("agentRuntimes", a.runtimeId)?.status.loginGeneration ?? null,
          } }),
          lastSnapshot: { usedPercent: acc.lastSnapshot?.usedPercent ?? null, resetsAt: ev.resetsAt, at: d.now, raw: { message: ev.message } },
          updatedAt: d.now,
        });
        return;
      }
    }
}
