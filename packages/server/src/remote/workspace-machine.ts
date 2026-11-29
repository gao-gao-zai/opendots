// SPDX-License-Identifier: GPL-3.0-or-later
// 工作区在哪台机器上、服务器上哪些进程记录还没确认（m7-spec 3.2 的 machineOf(ws)、4.6 第 5 条、6.4）。
// 只读读模型，不碰任何文件（12.4 第 5 条）。
import type { Machine, ManagedProcess, Workspace } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

type Store = Pick<ReadStore, "get" | "find">;

/**
 * machineOf(ws)（3.2）：工作区 → 项目 → machineId；null 是本机。项目找不到、工作区上冗余存的机器和项目的对不上，都抛错，
 * 绝不回落本机。机器记录在不在由调用方核对（gitFor、hostFor 会抛）。
 */
export function machineOfWorkspace(store: Store, ws: Pick<Workspace, "id" | "projectId" | "machineId">): string | null {
  const prj = store.get("projects", ws.projectId);
  if (!prj) throw new Error(`工作区 ${ws.id} 的项目 ${ws.projectId} 不在了`);
  const m = prj.machineId ?? null;
  if ((ws.machineId ?? null) !== m) throw new Error(`工作区 ${ws.id} 记的机器（${ws.machineId ?? "本机"}）和项目的（${m ?? "本机"}）对不上`);
  return m;
}

/** 进程记录归属的工作区（Agent 的看 Agent，检查的看检查记录，初始化的就是那个工作区）；归不到的为 null。 */
export function workspaceOfProcess(store: Store, p: Pick<ManagedProcess, "ownerKind" | "ownerId">): string | null {
  if (p.ownerKind === "workspace") return p.ownerId;
  if (p.ownerKind === "agent") return store.get("agents", p.ownerId)?.workspaceId ?? null;
  if (p.ownerKind === "check_run") return store.get("checkRuns", p.ownerId)?.workspaceId ?? null;
  return null;
}

/**
 * 这条远端进程记录现在的连接确认不了（4.4、4.5）：机器没连着；或者是这次连上之前起的（上一次连接留下的，
 * 和 core 的 machine.cleaned 一样按 link.since 分）；或者上次清理报了杀不掉、不知道、没提到（pendingCleanup）。
 * 机器记录不在了也算确认不了。
 */
export function unconfirmedOnMachine(m: Machine | null | undefined, p: Pick<ManagedProcess, "id" | "updatedAt">): boolean {
  if (!m || m.link.state !== "ready") return true;
  const pc = m.pendingCleanup;
  if (pc && (pc.stuck.includes(p.id) || pc.unknown.includes(p.id) || pc.unmentioned.includes(p.id))) return true;
  return p.updatedAt <= m.link.since;
}

/** 这台服务器上还 running、现在的连接确认不了的进程记录。 */
export function unconfirmedProcesses(store: Store, machineId: string): ManagedProcess[] {
  const m = store.get("machines", machineId);
  return store.find("processes", { machineId, status: "running" }).filter((p) => unconfirmedOnMachine(m, p));
}

/** 这个工作区里还有没确认的进程记录（4.6 第 5 条：远端的检查点这时推迟）。 */
export function workspaceUnconfirmedProcesses(store: Store, machineId: string, workspaceId: string): ManagedProcess[] {
  return unconfirmedProcesses(store, machineId).filter((p) => workspaceOfProcess(store, p) === workspaceId);
}
