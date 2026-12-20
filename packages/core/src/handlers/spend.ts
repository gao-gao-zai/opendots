// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 的花费落盘（m5-spec 6.1、6.2）：agent.spend.record 把这一轮的累计用量和花费写进 AgentTurn.spend（替换，不累加；seq 只增），
// 跨过上限时打断有计量的 Agent（budget.interruptMetered）、任务单到 80%、100% 时提醒；"暂停 Dot 并通知你"由服务端补上
// （proxy/spend.ts，Dot 空闲时提交 dot.pause），和调度里的 cost_cap 挡住成对。C 块的文件。
import { goalCost, unresolvedCost } from "../goal-cost.ts";
import type { AgentSpend, AgentTurn } from "@opendots/contracts";
import { anyCapConfigured, capStatus, dotMetered, periodKey, reachedUsd, totalCapStatus } from "../cost.ts";
import { workflowBudgetProblem, updateWorkflow } from "./workflow-state.ts";
import { setAgent } from "./helpers.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { budgetOnPause, checkWorkOrderBudget, interruptMeteredAgent, interruptMeteredAgents } from "./budget.ts";
import { must, notify, oneLine, reject } from "./helpers.ts";

type H = Pick<HandlerMap, "agent.spend.record" | "work_order.reconcile_cost">;

/** 不计量的来源：记下 token，但美元数不计入（m5-spec 6.1："走订阅额度，不计入花费"、"登录方式不明，花费没有计入"）。 */
const UNMETERED = new Set<AgentSpend["source"]>(["unmetered", "unknown_auth"]);

/** 通知编号里不能有空白（contracts 的 idSchema：`ntf:` 后面不含空白）。 */
function idPart(s: string): string {
  return s.replace(/\s+/g, "_").slice(0, 200);
}

/**
 * 登录方式不明（m5-spec 2.15、6.1 的 unknown_auth）：这个 Dot（外部大脑的 Dot 自己，或者 Agent 归属的 Dot）设了上限、
 * 或者设了平台总上限时通知你一次（cost_untracked，每个条目一次）。agent.spend.record 和 dot.turn.record 都调。
 */
export function noteCostUntracked(d: Draft, runtimeId: string, dotId: string | null): void {
  const dot = dotId ? d.get("dots", dotId) : null;
  if (!anyCapConfigured(d.settings(), dot)) return;
  const id = `ntf:cost_untracked:${idPart(runtimeId)}`;
  if (d.get("notifications", id)) return;
  const name = oneLine(d.get("agentRuntimes", runtimeId)?.name ?? runtimeId, 60);
  notify(d, "cost_untracked", `「${name}」的花费没有计入上限`, `读不出条目「${name}」的登录方式，不知道它是不是按量计费，它的花费没有计入上限。`, {
    dotId,
    id,
  });
}

/**
 * 单价未知（m5-spec 6.8）、登录方式不明（第 2.15 节）：设了上限（这个 Agent 所属 Dot 的，或者平台总的）时通知你一次，
 * 每个条目加模型一次（cost_untracked 每个条目一次）。
 */
function noteUntracked(d: Draft, runtimeId: string, dotId: string | null, spend: AgentSpend): void {
  if (spend.source === "unknown_auth") {
    noteCostUntracked(d, runtimeId, dotId);
    return;
  }
  if (UNMETERED.has(spend.source)) return;
  const dot = dotId ? d.get("dots", dotId) : null;
  if (!anyCapConfigured(d.settings(), dot)) return;
  const name = oneLine(d.get("agentRuntimes", runtimeId)?.name ?? runtimeId, 60);
  // 整轮没单价的按 spend.model；同一轮里部分模型没单价的按 unpricedModels（审查 C-MONEY-3）。每个条目加模型一次。
  const models = new Set(spend.unpricedModels ?? []);
  if (spend.costUsd === null && spend.model) models.add(spend.model);
  for (const model of models) {
    const id = `ntf:price_unknown:${idPart(runtimeId)}:${idPart(model)}`;
    if (d.get("notifications", id)) continue;
    notify(
      d,
      "price_unknown",
      `「${name}」的模型 ${oneLine(model, 80)} 单价未知`,
      `平台的模型目录里没有 ${oneLine(model, 80)} 的单价，这个模型的花费没有计入上限。请在条目「${name}」里填上单价（price），之后按它算。`,
      { dotId, id },
    );
  }
}

/** 没走代理的 Agent 一轮结束时：按自报的累计花费的差值记（m5-spec 6.1、6.2）。 */
export function reportedSpend(turn: AgentTurn): AgentSpend | null {
  const r = turn.reportedCost;
  if (turn.status === "running" || !r || r.lastUsd === null || r.lastUsd <= r.startUsd || turn.spend) return null;
  return {
    seq: 1,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    model: r.model,
    costUsd: r.source === "agent_reported" ? r.lastUsd - r.startUsd : null,
    source: r.source,
    priceRef: null,
    // 中断或失败时最后一次读数可能在轮次结束之前，只计已知差额，保留页面上的不完整提示。
    complete: turn.status === "completed",
  };
}

function writeSpend(d: Draft, turn: AgentTurn, spend: AgentSpend): void {
  const recorded = { ...turn, spend };
  delete recorded.reportedCost;
  d.put("agentTurns", recorded);
}

function applySpendLimits(d: Draft, turn: AgentTurn, spend: AgentSpend): void {
  const prev = turn.spend;
  const a = d.get("agents", turn.agentId);
  if (a) noteUntracked(d, a.runtimeId, turn.dotId, spend);
  if (a?.workflowId) {
    const workflow = d.get("workflows", a.workflowId);
    // 受管单的单项预算只拦新的付费阶段。补账不能中断已批准轮次或改写已完成的验证。
    const budget = workflow && !workflow.managedRevision ? workflowBudgetProblem(d, workflow) : null;
    if (workflow && budget) {
      updateWorkflow(d, workflow.id, { state: "blocked", error: budget });
      if (["running", "waiting"].includes(a.status) && a.currentTurnId && !a.interruptRequested) {
        d.effect({ type: "agent.interrupt", payload: { agentId: a.id, turnId: a.currentTurnId } });
        setAgent(d, a.id, { interruptRequested: true });
      }
    }
  }
  const grew = (spend.costUsd ?? 0) > (prev?.costUsd ?? 0);
  if (grew) {
    // 跨过上限：打断这个 Dot（平台总上限时是所有）正在跑的有计量的 Agent（m5-spec 6.5）。已经要求打断的不再发。
    const nowMs = Date.parse(d.now);
    if (turn.dotId && capStatus(d, turn.dotId, nowMs)) interruptMeteredAgents(d, turn.dotId);
    if (totalCapStatus(d, nowMs)) interruptMeteredAgents(d, null);
    // 这一轮在上一个周期（午夜、月底之前）开始的：花费记在开始的那个周期（6.2），那个周期的上限也要查，
    // 到了就打断这个 Agent，哪怕那个周期已经过去了（spec 没写清"按开始时间记"和"本周期"怎么配合，这里按记在哪个周期就查哪个周期补上）。
    const startMs = Date.parse(turn.startedAt);
    if (Number.isFinite(startMs) && periodKey("daily", startMs) !== periodKey("daily", nowMs) && a?.currentTurnId === turn.id) {
      const past = turn.dotId ? capStatus(d, turn.dotId, startMs) : null;
      if (past || totalCapStatus(d, startMs)) interruptMeteredAgent(d, d.get("agents", a.id)!);
    }
    // 任务单预算（m5-spec 6.7）：按这一轮开始时的归属。
    const wo = turn.workOrderId ? d.get("workOrders", turn.workOrderId) : null;
    if (wo) checkWorkOrderBudget(d, wo);
    const limit = wo?.managed?.goalBudgetUsd;
    if (wo?.managed && limit && reachedUsd(goalCost(d, wo).totalUsd, limit)) {
      for (const sibling of d.find("workOrders", { "managed.goalId": wo.managed.goalId })) {
        for (const running of d.find("agents", { workOrderId: sibling.id, status: "running" })) interruptMeteredAgent(d, running);
      }
    }
  }
}

/**
 * 重启时在 runtime.reconcile 的同一事务里补记自报花费。先写齐各轮，再核对预算，
 * 这样工作流不会因为另一轮还没补记就误判费用未知，调度也不会在两笔费用之间启动 Agent。
 */
export function reconcileReportedSpend(d: Draft): void {
  const pending: { turn: AgentTurn; spend: AgentSpend }[] = [];
  for (const turn of d.find("agentTurns", { "reportedCost.lastUsd": { gte: 0 } })) {
    const spend = reportedSpend(turn);
    if (!spend) continue;
    writeSpend(d, turn, spend);
    pending.push({ turn, spend });
  }
  const charged = new Set<string>();
  for (const { turn, spend } of pending) {
    applySpendLimits(d, turn, spend);
    if (turn.dotId && spend.costUsd !== null) charged.add(turn.dotId);
  }
  // 重启对账时服务端还没订阅事件。按平时已记账触发的同一条件暂停空闲 Dot。
  const result = d.result;
  for (const dotId of charged) {
    const dot = d.get("dots", dotId);
    if (dot?.status !== "idle" || !dotMetered(d, dot)) continue;
    const hit = capStatus(d, dotId, Date.parse(d.now));
    if (hit) budgetOnPause(d, dot, { dotId, dotTurnId: null, reason: hit.reason, period: hit.period });
  }
  d.result = result;
}

export const spendHandlers: H = {
  "work_order.reconcile_cost"(d, cmd) {
    if (d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId)) reject("forbidden", "仅主控本人可核对账单");
    const p = cmd.body.payload;
    const wo = must(d, "workOrders", p.workOrderId, "任务单");
    const turn = must(d, "agentTurns", p.turnId, "轮次");
    const prev = turn.spend;
    if (!wo.managed || wo.managed.revision !== p.revision || turn.workOrderId !== wo.id ||
        (prev?.seq ?? null) !== p.expectedSeq || !unresolvedCost(turn)) reject("conflict", "费用或任务已变化，请刷新后核对");
    if (p.costUsd < (prev?.costUsd ?? reportedSpend(turn)?.costUsd ?? 0)) reject("bad_request", "账单总额不能低于已计入金额");
    // An owner's total is not a proxy reading. Retain the last proxy counters separately
    // so a late response can resume that stream even after a restart or a second review.
    const proxyBase = turn.costReview?.proxyBase ?? (prev?.source === "proxy_estimate" ? prev : undefined);
    const spend: AgentSpend = {
      seq: prev?.seq ?? 0, requests: prev?.requests ?? 0, inputTokens: prev?.inputTokens ?? 0, outputTokens: prev?.outputTokens ?? 0,
      cacheReadTokens: prev?.cacheReadTokens ?? 0, cacheWriteTokens: prev?.cacheWriteTokens ?? 0,
      cacheWrite1hTokens: prev?.cacheWrite1hTokens ?? 0, model: prev?.model ?? turn.reportedCost?.model ?? null,
      costUsd: p.costUsd, source: "measured", priceRef: "owner-confirmed", complete: true,
    };
    writeSpend(d, { ...turn, costReview: { at: d.now, evidence: p.evidence, costUsd: p.costUsd, priorSeq: p.expectedSeq, proxyBase } }, spend);
    applySpendLimits(d, turn, spend);
    d.result = { turnId: turn.id, costUsd: spend.costUsd };
  },
  "agent.spend.record"(d, cmd) {
    if (cmd.actor !== "runtime") reject("forbidden", "只有平台能记花费");
    const p = cmd.body.payload;
    const turn = must(d, "agentTurns", p.turnId, "轮次");
    if (turn.agentId !== p.agentId) reject("bad_request", `轮次 ${turn.id} 不属于 Agent ${p.agentId}`);
    const prev = turn.spend;
    // 记的是累计值：seq 不比已有的大就忽略（重放、晚到的旧值，m5-spec 6.2）。
    if (prev && p.spend.seq <= prev.seq) {
      d.emit({ type: "timer.skipped", payload: { commandType: "agent.spend.record", objectId: turn.id, reason: `seq ${p.spend.seq} 不比已记的 ${prev.seq} 大` } });
      d.result = { turnId: turn.id, ignored: true, seq: prev.seq };
      return;
    }
    const incoming: AgentSpend = UNMETERED.has(p.spend.source) ? { ...p.spend, costUsd: null } : p.spend;
    let spend = incoming;
    let updated = turn;
    if (turn.costReview && prev) {
      // A terminal turn does not prove all proxy requests were observed. Preserve the
      // largest known lower bound and reopen reconciliation, without counting overlaps twice.
      if (incoming.source === "proxy_estimate")
        updated = { ...turn, costReview: { ...turn.costReview, proxyBase: incoming } };
      const finalMeasurement = incoming.source === "measured" && incoming.complete &&
        incoming.costUsd !== null && !incoming.unpricedModels?.length;
      if (!finalMeasurement) {
        const highest = (incoming.costUsd ?? -1) > (prev.costUsd ?? -1) ? incoming : prev;
        spend = { ...highest, seq: incoming.seq, complete: false };
      }
    }
    writeSpend(d, updated, spend);
    applySpendLimits(d, turn, spend);
    d.result = { turnId: turn.id, seq: spend.seq };
  },
};
