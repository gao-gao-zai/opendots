// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 的花费落盘（m5-spec 6.1、6.2）：agent.spend.record 把这一轮的累计用量和花费写进 AgentTurn.spend（替换，不累加；seq 只增），
// 跨过上限时打断有计量的 Agent（budget.interruptMetered）、任务单到 80%、100% 时提醒；"暂停 Dot 并通知你"由服务端补上
// （proxy/spend.ts，Dot 空闲时提交 dot.pause），和调度里的 cost_cap 挡住成对。C 块的文件。
import type { AgentSpend } from "@opendots/contracts";
import { anyCapConfigured, capStatus, periodKey, totalCapStatus } from "../cost.ts";
import { workflowBudgetProblem, updateWorkflow } from "./workflow-state.ts";
import { setAgent } from "./helpers.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { checkWorkOrderBudget, interruptMeteredAgent, interruptMeteredAgents } from "./budget.ts";
import { must, notify, oneLine, reject } from "./helpers.ts";

type H = Pick<HandlerMap, "agent.spend.record">;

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

export const spendHandlers: H = {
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
    const spend: AgentSpend = UNMETERED.has(p.spend.source) ? { ...p.spend, costUsd: null } : p.spend;
    const recorded = { ...turn, spend };
    delete recorded.reportedCost;
    d.put("agentTurns", recorded);
    const a = d.get("agents", turn.agentId);
    if (a) noteUntracked(d, a.runtimeId, turn.dotId, spend);
    if (a?.workflowId) {
      const workflow = d.get("workflows", a.workflowId);
      const budget = workflow ? workflowBudgetProblem(d, workflow) : null;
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
    }
    d.result = { turnId: turn.id, seq: spend.seq };
  },
};
