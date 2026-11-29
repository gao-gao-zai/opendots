// SPDX-License-Identifier: GPL-3.0-or-later
// 进程登记和退出（4.5、4.8）。
// 里程碑 7（m7-spec 4.4～4.6）：远端进程带 machineId；machine_lost（重连确认清掉、你放弃了）和 restart_cleanup 一样只改 sessionLoaded。
import { isRemoteProcessContainer, parseRemoteProcessContainer, type ManagedProcess, type TerminateReason } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { must, reject, setAgent } from "./helpers.ts";
import { continueStop, onUnexpectedExit } from "./lifecycle.ts";

type H = Pick<HandlerMap, "process.started" | "process.exited">;

const GONE = ["stopped", "archived"] as const;

export const processHandlers: H = {
  "process.started"(d, cmd) {
    const p = cmd.body.payload;
    const prev = d.get("processes", p.processId);
    if (prev) {
      d.put("processes", prev);
      return;
    }
    // 防漏（m7-spec 12.4 第 2 条）：远端进程的 container 必须是 remote:<这台机器>:...，本机进程的不能是 remote: 开头。
    if (p.machineId !== null) {
      if (!d.get("machines", p.machineId)) reject("not_found", `服务器 ${p.machineId} 不在了`);
      if (parseRemoteProcessContainer(p.container)?.machineId !== p.machineId) reject("bad_request", "远端进程的 container 要写成 remote:<机器编号>:<boot id>:<容器>");
    } else if (isRemoteProcessContainer(p.container)) {
      reject("bad_request", "本机进程的 container 不能以 remote: 开头");
    }
    const owner = p.agentId ? d.get("agents", p.agentId) : null;
    if (owner && (owner.machineId ?? null) !== p.machineId) reject("bad_request", "进程和它的 Agent 不在同一台机器上");
    d.put("processes", {
      id: p.processId,
      ownerKind: p.ownerKind,
      ownerId: p.ownerId,
      agentId: p.agentId,
      generation: p.generation,
      pid: p.pid,
      startedAtOs: p.startedAtOs,
      commandLine: p.commandLine,
      container: p.container,
      status: "running",
      terminateReason: null,
      exitCode: null,
      updatedAt: d.now,
      machineId: p.machineId,
    });
    // 停止和启动撞在一起：已经停下或换了代次的 Agent，新起的进程立即结束（4.5）。
    const a = p.agentId ? d.get("agents", p.agentId) : null;
    if (a && p.ownerKind === "agent" && (GONE.includes(a.status as (typeof GONE)[number]) || a.status === "stopping" || a.generation !== p.generation)) {
      d.effect({ type: "process.terminate", payload: { processId: p.processId, ownerKind: "agent", ownerId: a.id, reason: "stop" } });
    }
  },

  "process.exited"(d, cmd) {
    const p = cmd.body.payload;
    const proc = must(d, "processes", p.processId, "进程");
    if (proc.status === "exited") {
      d.put("processes", proc);
      return;
    }
    markProcessExited(d, proc, p.exitCode, p.terminateReason ?? proc.terminateReason);
  },
};

/** 只改 sessionLoaded、不再走一遍意外退出的结束原因（m7-spec 4.6 第 8 条：machine_lost 和 restart_cleanup 同一组）。 */
const QUIET_EXIT: ReadonlySet<TerminateReason> = new Set<TerminateReason>(["idle_close", "archive", "config_mismatch", "restart_cleanup", "machine_lost"]);

/**
 * 把一条 running 的进程记录记成退出，再推进它的 Agent（process.exited、machine.abandon_processes 共用）。
 * 远端进程从机器的 pendingCleanup 里拿掉（机器页的数量跟着变）。
 */
export function markProcessExited(d: Draft, proc: ManagedProcess, exitCode: number | null, terminateReason: TerminateReason | null): void {
  d.put("processes", { ...proc, status: "exited", exitCode, terminateReason, updatedAt: d.now });
  if (proc.machineId) dropPendingCleanup(d, proc.machineId, [proc.id]);
  const a = proc.agentId ? d.get("agents", proc.agentId) : null;
  if (!a) return;
  if (a.status === "stopping") {
    if (proc.ownerKind === "agent") setAgent(d, a.id, { sessionLoaded: false });
    continueStop(d, a.id);
    return;
  }
  // 项目检查的进程退出由 check_run.execute 的结果处理；旧代次的进程不影响现在的会话。
  if (proc.ownerKind !== "agent" || proc.generation !== a.generation) return;
  if (terminateReason && QUIET_EXIT.has(terminateReason)) {
    if (a.sessionLoaded) setAgent(d, a.id, { sessionLoaded: false });
    else d.put("agents", a);
    return;
  }
  onUnexpectedExit(d, a.id);
}

/** 从机器的 pendingCleanup 里拿掉这些进程记录编号；都空了记成 null。 */
export function dropPendingCleanup(d: Draft, machineId: string, processIds: readonly string[]): void {
  const m = d.get("machines", machineId);
  if (!m?.pendingCleanup) return;
  const drop = new Set(processIds);
  const keep = (xs: readonly string[]) => xs.filter((x) => !drop.has(x));
  const next = { stuck: keep(m.pendingCleanup.stuck), unknown: keep(m.pendingCleanup.unknown), unmentioned: keep(m.pendingCleanup.unmentioned) };
  const same = next.stuck.length === m.pendingCleanup.stuck.length && next.unknown.length === m.pendingCleanup.unknown.length && next.unmentioned.length === m.pendingCleanup.unmentioned.length;
  if (same) return;
  const empty = next.stuck.length + next.unknown.length + next.unmentioned.length === 0;
  d.put("machines", { ...m, pendingCleanup: empty ? null : next, updatedAt: d.now });
}
