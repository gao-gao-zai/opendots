// SPDX-License-Identifier: GPL-3.0-or-later
// 机器页的读接口（m7-spec 13.1）：GET /machines、GET /machines/:id 返回 MachineView——机器本身，加上服务端按读模型算的几样：
// 检测表（2.3，S/remote/install-hints.ts）、没确认清掉的进程（2.6 第 4 条、4.5 的放弃范围）、删机器的两个前提（4.5 末）、
// 实例编号（3.4，删机器后网页写出服务器上要手动删的目录）、这台机器排着的动作（拿指纹、连接、装 SDK 的进度）。
// 写操作都是命令（contracts/routes.ts 的 COMMAND_ROUTES，只认网页会话，D-352）。
import type { AgentStatus, Machine, MachineActivity, MachineUnconfirmedProcess, MachineView } from "@opendots/contracts";
import { legacyView, managedRecord } from "@opendots/core";
import { clientOf } from "./auth.ts";
import type { Context, Hono } from "hono";
import { machineDetectionTable, type SandboxProbeFailureInfo } from "../remote/install-hints.ts";
import type { ReadStore } from "../types.ts";
import type { HttpAppDeps } from "./deps.ts";
import { notFound } from "./errors.ts";

/** 删机器时要停下的 Agent（照 core 的 machine.delete：这些状态的，或者会话还加载着的）。 */
const LIVE_ON_MACHINE: readonly AgentStatus[] = ["queued", "starting", "running", "waiting", "finishing", "stopping", "limited"];

type MachineStore = Pick<ReadStore, "find" | "get" | "effects" | "platformState">;

/**
 * 没确认清掉的进程记录（4.5 的表）：连着（ready）时只限 pendingCleanup 里还是 running 的，同一个编号报在几处的按
 * stuck → unknown → unmentioned 只认第一处（照 core 的 machine.cleaned）；连不上时是这台机器上所有还是 running 的。
 * 和 core 的 machine.abandon_processes 用的是同一个范围，网页带着这些编号去放弃。
 */
export function unconfirmedProcesses(store: MachineStore, m: Machine): MachineUnconfirmedProcess[] {
  const running = store.find("processes", { machineId: m.id, status: "running" });
  const byId = new Map(running.map((p) => [p.id, p]));
  const picked: [string, MachineUnconfirmedProcess["category"]][] = [];
  if (m.link.state === "ready") {
    const seen = new Set<string>();
    for (const category of ["stuck", "unknown", "unmentioned"] as const) {
      for (const id of m.pendingCleanup?.[category] ?? []) {
        if (seen.has(id) || !byId.has(id)) continue;
        seen.add(id);
        picked.push([id, category]);
      }
    }
  } else {
    for (const p of running) picked.push([p.id, "lost"]);
  }
  return picked.map(([id, category]) => {
    const p = byId.get(id)!;
    const agent = p.agentId ? store.get("agents", p.agentId) : null;
    return { id, category, ownerKind: p.ownerKind, agentId: p.agentId, agentTitle: agent?.title ?? null, updatedAt: p.updatedAt };
  });
}

/** 这台机器排着、正在跑的动作（machine:<编号> 队列）。 */
export function machineActivity(store: MachineStore, machineId: string): MachineActivity {
  const out: MachineActivity = { probe: null, connect: null, installSdk: null };
  for (const e of store.effects({ queueKey: `machine:${machineId}`, status: ["pending", "running"] })) {
    const b = e.body;
    if (b.type === "machine.probe") out.probe ??= b.payload.what;
    else if (b.type === "machine.connect") out.connect ??= b.payload.action;
    else if (b.type === "machine.install_sdk") out.installSdk = e.status === "running" || out.installSdk === "running" ? "running" : "pending";
  }
  return out;
}

/** 这台机器这次连上后的沙箱探测出错（只在内存里，registry 给）；不给时当没有。 */
export type SandboxProbeFailureOf = (machineId: string) => SandboxProbeFailureInfo | null;

export function machineView(store: MachineStore, m: Machine, probeFailure?: SandboxProbeFailureOf): MachineView {
  const runningProcesses = store.find("processes", { machineId: m.id, status: "running" }).length;
  const liveAgents = store.find("agents", { machineId: m.id }).filter((a) => LIVE_ON_MACHINE.includes(a.status) || a.sessionLoaded).length;
  return {
    ...m,
    checks: machineDetectionTable(m, { sandboxProbeFailure: probeFailure?.(m.id) ?? null }),
    unconfirmed: unconfirmedProcesses(store, m),
    runningProcesses,
    liveAgents,
    instanceId: store.platformState("remote_instance")?.instanceId ?? null,
    activity: machineActivity(store, m.id),
  };
}

/** prefix 是 API_PREFIX（reads.ts 传进来）。按登记先后排。 */
export function registerMachineReadRoutes(app: Hono, deps: Pick<HttpAppDeps, "store" | "sandboxProbeFailure">, prefix: string): void {
  const { store, sandboxProbeFailure } = deps;
  const legacy = legacyView(store);
  const visible = (c: Context, m: Machine) => {
    if (!clientOf(c)) return machineView(store, m, sandboxProbeFailure);
    const view = machineView(legacy, m, sandboxProbeFailure);
    const pending = m.pendingCleanup;
    if (pending) {
      const allowed = (id: string) => !managedRecord(store, store.get("processes", id));
      view.pendingCleanup = {
        stuck: pending.stuck.filter(allowed), unknown: pending.unknown.filter(allowed), unmentioned: pending.unmentioned.filter(allowed),
      };
    }
    return view;
  };
  app.get(`${prefix}/machines`, (c: Context) => {
    const items = store.find("machines", {}, { orderBy: "createdAt" }).map((m) => visible(c, m));
    return c.json({ items, nextCursor: null });
  });
  app.get(`${prefix}/machines/:id`, (c: Context) => {
    const m = store.get("machines", c.req.param("id") ?? "");
    if (!m) throw notFound("没有这台服务器");
    return c.json(visible(c, m));
  });
}
