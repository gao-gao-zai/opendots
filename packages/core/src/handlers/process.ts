// SPDX-License-Identifier: GPL-3.0-or-later
// 进程登记和退出（4.5、4.8）。
import type { HandlerMap } from "../decide.ts";
import { must, setAgent } from "./helpers.ts";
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
      // 里程碑 7：远端进程的 machineId 由 P1 块经 process.started 带进来；现在只有本机进程。
      machineId: null,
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
    d.put("processes", { ...proc, status: "exited", exitCode: p.exitCode, terminateReason: p.terminateReason ?? proc.terminateReason, updatedAt: d.now });
    const a = proc.agentId ? d.get("agents", proc.agentId) : null;
    if (!a) return;
    if (a.status === "stopping") {
      if (proc.ownerKind === "agent") setAgent(d, a.id, { sessionLoaded: false });
      continueStop(d, a.id);
      return;
    }
    // 项目检查的进程退出由 check_run.execute 的结果处理；旧代次的进程不影响现在的会话。
    if (proc.ownerKind !== "agent" || proc.generation !== a.generation) return;
    switch (p.terminateReason) {
      case "idle_close":
      case "archive":
      case "config_mismatch":
      case "restart_cleanup":
        if (a.sessionLoaded) setAgent(d, a.id, { sessionLoaded: false });
        else d.put("agents", a);
        return;
      default:
        onUnexpectedExit(d, a.id);
    }
  },
};
