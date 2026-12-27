// SPDX-License-Identifier: GPL-3.0-or-later
import { unresolvedCost } from "@opendots/core";
import { AGENT_HOLDS_SLOT, type Agent, type AgentTurn, type ManagedProcess, type WorkOrder } from "@opendots/contracts";
import { unconfirmedOnMachine } from "../remote/workspace-machine.ts";
import type { Db } from "../db/database.ts";
import type { ReadStore } from "../types.ts";
import { fingerprint } from "./resources.ts";

// 私聊和私网只在各自验权后调用。短号仅用于查找，保留原私聊卡片的编码。
export const shortCode = (id: string) => fingerprint(id).slice(0, 8).toUpperCase();

// 只记录入口类别。绝不向其他端展示私聊账号、话题、消息或设备标签。
export function initOrderSources(db: Db) {
  db.exec("CREATE TABLE IF NOT EXISTS remote_order_sources (work_order_id TEXT PRIMARY KEY, channel TEXT NOT NULL)");
}
export function recordOrderSources(db: Db, ids: string[], channel: "telegram" | "qq" | "console") {
  for (const id of ids) db.run("INSERT OR IGNORE INTO remote_order_sources VALUES(?,?)", id, channel);
}
export function orderSource(db: Db, id: string) {
  const source = db.get<{ channel: string }>("SELECT channel FROM remote_order_sources WHERE work_order_id=?", id);
  return orderSourceLabel(source?.channel);
}
export function orderSourceLabel(channel?: string) {
  return channel === "telegram" ? "Telegram 本人私聊" : channel === "qq" ? "QQ 本人私聊" :
    channel === "console" ? "私网浏览器" : "主控或未记录的入口";
}
export function questionPhase(store: ReadStore, id: string, session: string) {
  const turn = store.get("dotTurns", "managed:" + id);
  if (!turn || turn.sessionId !== session) return "已提交，暂未确认开始";
  if (turn.endedAt) return "本轮已结束，暂未取得可用回复";
  return "正在生成回复";
}

const agentLabels = {
  queued: "已排队", starting: "正在启动", running: "运行中", waiting: "等待输入", finishing: "收尾中",
  idle: "空闲", completed: "已完成", limited: "受限", stopping: "正在停止，等待回执",
  stopped: "已停止", interrupted: "已中断", failed: "失败", archived: "已归档",
};

export function recoveryPending(w: WorkOrder) {
  return !!w.managed?.recovery && !w.managed.recovery.confirmedAt;
}

// 工单修订号不会随报告、轮次或检查结果更新，验收卡必须另行绑定这些依据。
export function reviewProof(store: ReadStore, order: WorkOrder) {
  const agentId = order.managed?.artifactAgentId ?? order.managed?.agentId;
  const turn = agentId && store.find("agentTurns", { agentId }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
  return { turn, check: turn && turn.checkRunId && store.get("checkRuns", turn.checkRunId) };
}

export function executionState(store: ReadStore, w: WorkOrder, machine: string, knownTurns?: readonly AgentTurn[],
  known?: { agent: Agent | null; processes: readonly ManagedProcess[] }) {
  const m = w.managed!;
  const agent = known ? known.agent : m.agentId ? store.get("agents", m.agentId) : null;
  const current = agent && agent.workOrderId === w.id && agent.dotId === w.dotId ? agent : null;
  const turns = knownTurns ?? store.find("agentTurns", { workOrderId: w.id });
  const processes = current ? known?.processes ?? store.find("processes", { agentId: current.id }) : [];
  const pending = recoveryPending(w);
  const reviewPending = !!current && (current.status === "queued" || current.status === "limited" ||
    AGENT_HOLDS_SLOT.includes(current.status) || turns.some(t => t.status === "running") ||
    (!current.sessionLoaded && processes.some(p => p.status === "running")));
  const needsCheck = pending || !!m.changedHead || !!current?.stopping?.timedOut ||
    (!!m.agentId && (!current || (current.machineId ?? "local") !== machine)) ||
    turns.some(turn => turn.agentId === current?.id && (turn.finishLost || turn.recoveryCheckpointEffectId)) ||
    processes.some(p => p.abandoned ||
      (p.status === "running" && !!p.machineId && unconfirmedOnMachine(store.get("machines", p.machineId), p)));
  return { agent: current?.status ?? null, agentLabel: current && agentLabels[current.status],
    needsCheck, recoveryPending: pending, costPending: turns.some(unresolvedCost), reviewPending };
}
