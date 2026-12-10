// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的花费预算（m5-spec 6.7、11.2）的文字和判断：预算写什么、到了 80% 和到了预算的说法、填的金额对不对、
// 这张单下记过花费的每一笔。只照服务端记的显示：合计由平台算（core 的 workOrderCostParts，GET /work-orders/:id 的 cost），
// 网页不自己加总（不变量 17）。
import type { AgentSpend, AgentTurn, AgentTurnStatus, WorkOrder, WorkOrderDetail } from "@opendots/contracts";
import { formatCost } from "../info/info.ts";

/** 预算的说法（每个任务单都写明算哪些，m5-spec 6.7）。 */
export const WO_BUDGET_SCOPE = "只算这个任务单下有计量的 Agent、信息搜集和自动审核，不含 Dot 自己的对话；订阅额度、登录方式不明、单价未知的不计入";

/** 到了预算之后会怎样。 */
export const WO_BUDGET_REACHED = "这个任务单下有计量的 Agent 的新一轮、新派出在排队，正在跑的这一轮不打断，任务单不作废；调高或清掉预算后接着跑";

/** 到了 80% 之后会怎样。 */
export const WO_BUDGET_WARNED = "已经提醒办理的 Dot 省着用；到了预算时，这个任务单下有计量的 Agent 的新一轮、新派出会排队";

/** 预算那一格："$5.00"、"没设"。旧的任务单没有 budget 字段，当没设。 */
export function woBudgetValue(wo: Pick<WorkOrder, "budget">): string {
  const usd = wo.budget?.costUsd ?? null;
  return usd === null ? "没设" : formatCost(usd);
}

/** 到了 80%、到了预算（服务端记的提醒发过没有，每个任务单一次；调预算后重新算）。 */
export function woBudgetState(wo: Pick<WorkOrder, "budget">): { text: string; tone: "danger" | "warn"; detail: string } | null {
  const b = wo.budget;
  if (!b || b.costUsd === null) return null;
  if (b.reached) return { text: "到了预算", tone: "danger", detail: WO_BUDGET_REACHED };
  if (b.warned) return { text: "到了 80%", tone: "warn", detail: WO_BUDGET_WARNED };
  return null;
}

/** "已花 $1.62 / 预算 $2.00"；没设预算时"已花 $1.62 · 没设预算"；老的后台没给合计时只写预算。 */
export function woSpentText(wo: Pick<WorkOrderDetail, "budget" | "cost">): string {
  const budget = wo.budget?.costUsd ?? null;
  if (!wo.cost) return budget === null ? "预算：没设" : `预算 ${formatCost(budget)}`;
  const spent = `已花 ${formatCost(wo.cost.totalUsd)}`;
  return budget === null ? `${spent} · 没设预算` : `${spent} / 预算 ${formatCost(budget)}`;
}

/** 概要那一格："$1.62 / $2.00"（已花 / 预算）；老的后台没给合计时只写预算。 */
export function woBudgetCell(wo: Pick<WorkOrderDetail, "budget" | "cost">): string {
  const budget = woBudgetValue(wo);
  return wo.cost ? `${formatCost(wo.cost.totalUsd)} / ${budget}` : budget;
}

/** 进度条：已花占预算的百分之几（最多 100）。没设预算、老的后台没给合计时为 null。 */
export function woBudgetPercent(wo: Pick<WorkOrderDetail, "budget" | "cost">): number | null {
  const budget = wo.budget?.costUsd ?? null;
  if (!wo.cost || budget === null || budget <= 0) return null;
  return Math.min(100, Math.round((wo.cost.totalUsd / budget) * 100));
}

/** 分项："Agent $1.25 · 信息搜集 $0.25"（平台算好的两项）。 */
export function woCostPartsText(cost: NonNullable<WorkOrderDetail["cost"]>): string {
  return `Agent ${formatCost(cost.agentsUsd)} · 信息搜集 ${formatCost(cost.infoUsd)}${cost.reviewUsd === undefined ? "" : ` · 自动审核 ${formatCost(cost.reviewUsd)}`}`;
}

/** 填的金额对不对（work_order.set_budget 要求至少 $0.01）。没问题时为 null。 */
export function woBudgetIssue(v: number | null): string | null {
  if (v === null) return "填一个金额；不要预算点“清掉预算”";
  if (!Number.isFinite(v)) return "金额要是数字";
  if (v < 0.01) return "至少 $0.01";
  return null;
}

/** 任务单结束了就不能再设预算（服务端会拒）。 */
export function woBudgetEditable(wo: Pick<WorkOrder, "status">, terminal: readonly WorkOrder["status"][]): boolean {
  return !terminal.includes(wo.status);
}

/** 这张单下记过花费的一轮 Agent。 */
export interface WoSpendLine {
  key: string;
  agentId: string;
  agentTitle: string;
  /** 这个 Agent 的第几轮（和时间线上的"第 n 轮"一样，按轮次排的位置）。 */
  round: number;
  status: AgentTurnStatus;
  spend: AgentSpend;
  startedAt: string;
}

/**
 * 这张单下每一轮 Agent 记过的花费（AgentTurn.workOrderId 是这一轮开始时的归属，和平台算任务单花费的口径一样）。
 * 只看现在挂在这张单下的 Agent：中途转到别的单的 Agent 在这张单下跑过的轮次不在这里（平台的合计里有）。新的在前。
 */
export function woSpendLines(wo: Pick<WorkOrderDetail, "id" | "agents">, turnsOf: (agentId: string) => readonly AgentTurn[] | undefined): WoSpendLine[] {
  const lines: WoSpendLine[] = [];
  for (const a of wo.agents) {
    const turns = [...(turnsOf(a.id) ?? [])].sort((x, y) => x.ordinal - y.ordinal);
    turns.forEach((t, i) => {
      if (t.workOrderId !== wo.id || !t.spend) return;
      lines.push({ key: t.id, agentId: a.id, agentTitle: a.title, round: i + 1, status: t.status, spend: t.spend, startedAt: t.startedAt });
    });
  }
  return lines.sort((x, y) => y.startedAt.localeCompare(x.startedAt));
}
