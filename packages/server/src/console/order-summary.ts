// SPDX-License-Identifier: GPL-3.0-or-later
import { unresolvedCost } from "@opendots/core";
import type { WorkOrder } from "@opendots/contracts";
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
  return source?.channel === "telegram" ? "Telegram 本人私聊" : source?.channel === "qq" ? "QQ 本人私聊" :
    source?.channel === "console" ? "私网浏览器" : "主控或未记录的入口";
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

export function executionState(store: ReadStore, w: WorkOrder, machine: string) {
  const m = w.managed!;
  const agent = m.agentId ? store.get("agents", m.agentId) : null;
  const current = agent && agent.workOrderId === w.id && agent.dotId === w.dotId ? agent : null;
  const turns = store.find("agentTurns", { workOrderId: w.id });
  const pending = recoveryPending(w);
  const needsCheck = pending || !!m.changedHead || !!current?.stopping?.timedOut ||
    (!!m.agentId && (!current || (current.machineId ?? "local") !== machine)) ||
    turns.some(turn => turn.agentId === current?.id && (turn.finishLost || turn.recoveryCheckpointEffectId)) ||
    (!!current && store.find("processes", { agentId: current.id }).some(p => p.abandoned ||
      (p.status === "running" && !!p.machineId && unconfirmedOnMachine(store.get("machines", p.machineId), p))));
  return { agent: current?.status ?? null, agentLabel: current && agentLabels[current.status],
    needsCheck, recoveryPending: pending, costPending: turns.some(unresolvedCost) };
}
