// SPDX-License-Identifier: GPL-3.0-or-later
// Business file writes share a host-wide lease. Platform event/log/credential
// maintenance is deliberately outside this coordinator.
// 里程碑 7（m7-spec 4.11，D-353）：租约每台机器一份（本机算一台）。远端挡不住本机，本机挡不住远端，两台服务器之间也互不挡；
// Agent 看 Agent.machineId，进程看 ManagedProcess.machineId，动作看 effectMachineId。
import type { Agent, EffectBody, EffectRecord } from "@opendots/contracts";
import type { StateView } from "./state.ts";

export type HostWriteMode = "shared" | "exclusive";
const WRITING_EFFECTS = new Set<EffectBody["type"]>([
  "workspace.create_worktree", "workspace.init", "workspace.remove",
  "checkpoint.commit", "check_run.execute", "scope_check.execute", "conflict_check.execute",
  "merge.prepare", "merge.check", "merge.apply", "agent.environment.prepare", "agent.environment.clean",
  "runtime.install", "codex.windows_sandbox_setup",
]);
const ACTIVE = new Set<Agent["status"]>(["starting", "running", "waiting", "finishing", "stopping"]);
const RESTING = new Set<Agent["status"]>(["idle", "completed", "interrupted", "failed", "stopped"]);

export function effectAgentId(body: EffectBody): string | null {
  return "agentId" in body.payload && typeof body.payload.agentId === "string" ? body.payload.agentId : null;
}
export function agentHostWriteMode(a: Pick<Agent, "preset"> & Partial<Pick<Agent, "driver">>): HostWriteMode | null {
  // Only the verified Codex OS sandbox earns the read-only exemption. Other
  // drivers enforce their modes with rules, so keep a conservative shared lease.
  return a.preset === "read_only" && a.driver === "codex" ? null : a.preset === "full_access" ? "exclusive" : "shared";
}

// ---------- 按机器分（m7-spec 4.11） ----------

/** 租约的机器键：本机是 ""，服务器是机器编号；推不出来的动作是 ANY_MACHINE（和每台机器都算同一台，宁可多挡，绝不当本机）。 */
const LOCAL_MACHINE = "";
const ANY_MACHINE = "*";
type MachineKey = string;

function sameMachine(a: MachineKey, b: MachineKey): boolean {
  return a === ANY_MACHINE || b === ANY_MACHINE || a === b;
}
function agentMachine(a: Pick<Agent, "machineId">): MachineKey {
  return a.machineId ?? LOCAL_MACHINE;
}

/** effectMachineId 推不出来（m7-spec 4.11 表的最后一行：抛错，不当本机）。 */
export class EffectMachineUnknown extends Error {}

function stringField(payload: object, key: string): string | null {
  const v = (payload as Record<string, unknown>)[key];
  return typeof v === "string" ? v : null;
}

/**
 * 一个动作在哪台机器上（m7-spec 4.11）：null 是本机。
 * workspaceId → 工作区 → 项目 → machineId（项目记录不在时用工作区上冗余的那份）；只有 agentId → Agent.machineId；
 * runtime.install → 条目所在的机器；codex.windows_sandbox_setup → 本机；machine.*、project.clone → 动作里的 machineId；
 * 合并、冲突检查只带 projectId → 项目的机器。推不出来抛 EffectMachineUnknown。
 */
export function effectMachineId(view: StateView, body: EffectBody): string | null {
  const payload = body.payload as object;
  if (body.type === "codex.windows_sandbox_setup") return null;
  const workspaceId = stringField(payload, "workspaceId");
  if (workspaceId) {
    const ws = view.get("workspaces", workspaceId);
    if (ws) {
      const prj = view.get("projects", ws.projectId);
      return (prj ? prj.machineId : ws.machineId) ?? null;
    }
  }
  const agentId = stringField(payload, "agentId");
  if (agentId) {
    const a = view.get("agents", agentId);
    if (a) return a.machineId ?? null;
  }
  if (body.type === "runtime.install") {
    const rt = view.get("agentRuntimes", body.payload.runtimeId);
    if (rt) return rt.machineId ?? null;
  }
  if (body.type.startsWith("machine.") || (body.type as string) === "project.clone") {
    const machineId = stringField(payload, "machineId");
    if (machineId) return machineId;
  }
  const projectId = stringField(payload, "projectId");
  if (projectId) {
    const prj = view.get("projects", projectId);
    if (prj) return prj.machineId ?? null;
  }
  throw new EffectMachineUnknown(`推不出动作 ${body.type} 在哪台机器上`);
}

function effectMachine(view: StateView, body: EffectBody): MachineKey {
  try {
    return effectMachineId(view, body) ?? LOCAL_MACHINE;
  } catch (e) {
    if (e instanceof EffectMachineUnknown) return ANY_MACHINE;
    throw e;
  }
}

/**
 * 带上机器的租约方式（m7-spec 4.11 末、8.3，D-349）：服务器的沙箱探测没过时，这台机器上的 Codex 只能用完全访问；
 * 工作区任务的完全访问 Codex Agent 改拿共享租约，彼此照工作区写锁互斥（电脑任务、Claude 照旧独占）。沙箱还没探测过的照旧独占。
 */
function agentMode(view: StateView, a: Agent): HostWriteMode | null {
  const mode = agentHostWriteMode(a);
  // 只管 Codex：沙箱用不了说的是这台机器上 Codex 的沙箱（8.3）；Claude 没有系统沙箱，和本机一样照旧独占。
  if (mode !== "exclusive" || !a.machineId || a.executionKind === "host" || a.driver !== "codex") return mode;
  return view.get("machines", a.machineId)?.facts?.sandbox?.state === "unavailable" ? "shared" : mode;
}
function stopCheckpoint(body: EffectBody, id: string): boolean {
  return body.type === "checkpoint.commit" && body.payload.agentId === id && body.payload.marker === "stop";
}

/** A queued effect is a waiter, never a live lease. Only explicit lifecycle
 * reservations and an already-started task's stop checkpoint inherit a lease. */
export function agentHoldsHostWriteLease(view: StateView, a: Agent): boolean {
  if (!agentMode(view, a)) return false;
  if (a.sessionLoaded || view.find("processes", { agentId: a.id, status: "running" }).length > 0) return true;
  if (ACTIVE.has(a.status)) return true;
  return a.briefSent === true && view.effects({ status: ["pending", "running"], type: ["checkpoint.commit"] }).some((e) => stopCheckpoint(e.body, a.id));
}

export function hostWriteMode(view: StateView, body: EffectBody): HostWriteMode | null {
  const id = effectAgentId(body);
  const a = id ? view.get("agents", id) : null;
  if (body.type === "agent.start" || body.type === "agent.ensure_session") return a ? agentMode(view, a) : null;
  if (!WRITING_EFFECTS.has(body.type)) return null;
  // These operations only touch validated managed roots, regardless of the
  // permissions used by the previous/future model session.
  if (body.type === "agent.environment.prepare" || body.type === "agent.environment.clean") return "shared";
  return a && agentMode(view, a) === "exclusive" ? "exclusive" : "shared";
}
function waitingExclusive(view: StateView, except: string | null, machine: MachineKey): Agent[] {
  return view.find("agents", { status: "queued", preset: "full_access" }, { orderBy: "queuedAt" })
    .filter((a) => a.id !== except && !a.spawnApprovalRequestId && sameMachine(machine, agentMachine(a)) && agentMode(view, a) === "exclusive" &&
      !["account_limited", "cost_cap", "work_order_budget", "platform_paused"].includes(a.queuedReason ?? "") &&
      !(a.executionKind === "host" && ["cleaning", "cleaned", "missing"].includes(a.hostEnvironment?.state ?? "")));
}
function incompatible(a: HostWriteMode, b: HostWriteMode | null): boolean {
  return b !== null && (a === "exclusive" || b === "exclusive");
}
/** 这个动作是不是同一台机器上、和 mode 冲突的写入（先看方式，方式为 null 的不用推机器）。 */
function conflictingEffect(view: StateView, mode: HostWriteMode, machine: MachineKey, body: EffectBody): boolean {
  return incompatible(mode, hostWriteMode(view, body)) && sameMachine(machine, effectMachine(view, body));
}
function liveBlockers(view: StateView, mode: HostWriteMode, owner: string | null, effectId: string | null, machine: MachineKey): string[] {
  const out: string[] = [];
  for (const a of view.find("agents", {})) {
    if (a.id !== owner && sameMachine(machine, agentMachine(a)) && incompatible(mode, agentMode(view, a)) && agentHoldsHostWriteLease(view, a)) out.push(`agent:${a.id}`);
  }
  for (const proc of view.find("processes", { status: "running" })) {
    if (owner && proc.agentId === owner) continue;
    if (!sameMachine(machine, proc.machineId ?? LOCAL_MACHINE)) continue;
    const a = proc.agentId ? view.get("agents", proc.agentId) : null;
    const held = proc.ownerKind === "agent" ? (a ? agentMode(view, a) : "exclusive") : a && agentMode(view, a) === "exclusive" ? "exclusive" : "shared";
    if (incompatible(mode, held)) out.push(`process:${proc.id}`);
  }
  for (const e of view.effects({ status: ["running"] })) {
    if (e.effectId !== effectId && !(owner && effectAgentId(e.body) === owner) && conflictingEffect(view, mode, machine, e.body)) out.push(`effect:${e.effectId}`);
  }
  return out;
}
function isResting(a: Agent): boolean {
  return RESTING.has(a.status) || (a.status === "queued" && a.pendingIntent !== "start" && RESTING.has(a.queuedFrom ?? "idle"));
}
/** Deterministic scheduler reservation before starting/resuming an Agent. */
export function hostWriteBlockers(view: StateView, candidate: Agent): string[] {
  const mode = agentMode(view, candidate);
  if (!mode) return [];
  const machine = agentMachine(candidate);
  const out = liveBlockers(view, mode, candidate.id, null, machine);
  const inherited = !isResting(candidate) && candidate.status !== "queued" && agentHoldsHostWriteLease(view, candidate);
  if (inherited) return [...new Set(out)];
  const at = candidate.queuedAt ?? candidate.updatedAt;
  for (const e of view.effects({ status: ["pending"] })) {
    if (effectAgentId(e.body) === candidate.id || !conflictingEffect(view, mode, machine, e.body)) continue;
    // A predecessor's stop checkpoint retains its original lease through drain,
    // even when emitted after the exclusive request began waiting.
    const isFinishing = e.body.type === "checkpoint.commit" && e.body.payload.marker === "stop";
    if (isFinishing || e.createdAt <= at) out.push(`effect:${e.effectId}`);
  }
  const waiter = waitingExclusive(view, candidate.id, machine).find((a) => {
    const when = a.queuedAt ?? a.updatedAt;
    return (isResting(candidate) && mode === "shared") || when < at || (when === at && a.id < candidate.id);
  });
  if (waiter) out.push(`agent:${waiter.id}`);
  return [...new Set(out)];
}

/** A workspace's preparation is a dependency of the waiting exclusive Agent,
 * so letting it drain must not be prevented by that Agent's own fairness barrier. */
function workspaceDependency(body: EffectBody, waiter: Agent): boolean {
  return (body.type === "workspace.create_worktree" || body.type === "workspace.init") &&
    waiter.executionKind === "workspace" && body.payload.workspaceId === waiter.workspaceId;
}

/** Executor calls this while atomically claiming its in-memory lease as well. */
export function hostEffectWriteBlockers(view: StateView, effect: Pick<EffectRecord, "effectId" | "body" | "createdAt">): string[] {
  const mode = hostWriteMode(view, effect.body);
  if (!mode) return [];
  const machine = effectMachine(view, effect.body);
  const owner = effectAgentId(effect.body);
  const a = owner ? view.get("agents", owner) : null;
  const out = liveBlockers(view, mode, owner, effect.effectId, machine);
  if (a && !a.sessionLoaded) {
    // A lost/restarting owner is different from a loaded idle session. Its
    // unconfirmed old tree cannot race even its own checkpoint or cleanup.
    for (const proc of view.find("processes", { agentId: a.id, status: "running" })) out.push(`process:${proc.id}`);
  }
  const inherited = !!a && (agentHoldsHostWriteLease(view, a) || ACTIVE.has(a.status));
  // Held leases finish ahead of all unstarted waiters. Otherwise a pending init
  // could block a checkpoint while itself waiting on the checkpoint's owner.
  if (inherited) return [...new Set(out)];
  for (const e of view.effects({ status: ["pending"] })) {
    if (e.effectId === effect.effectId || (owner && effectAgentId(e.body) === owner) || !conflictingEffect(view, mode, machine, e.body)) continue;
    if (e.createdAt < effect.createdAt || (e.createdAt === effect.createdAt && e.effectId < effect.effectId)) out.push(`effect:${e.effectId}`);
  }
  // Select the earliest barrier once. Its own preparation must drain before
  // later exclusive waiters; skipping it and searching again creates A↔B
  // dependency cycles when both workspaces need initialization.
  const waiter = waitingExclusive(view, null, machine).find((w) => (w.queuedAt ?? w.updatedAt) < effect.createdAt);
  if (waiter && waiter.id !== owner && !workspaceDependency(effect.body, waiter)) out.push(`agent:${waiter.id}`);
  return [...new Set(out)];
}

/** Idle sessions have no right to begin another turn ahead of an exclusive
 * waiter. Their native thread survives; their entire process tree must exit. */
export function idleHostWritersToSuspend(view: StateView): Agent[] {
  // 按机器算（m7-spec 4.11）：只有同一台机器上有人等着写，才让这台机器上的空闲会话退出。
  const exclusiveWaiting = new Set<MachineKey>();
  const writableWaiting = new Set<MachineKey>();
  for (const e of view.effects({ status: ["pending"] })) {
    const mode = hostWriteMode(view, e.body);
    if (mode === null) continue;
    const machine = effectMachine(view, e.body);
    writableWaiting.add(machine);
    if (mode === "exclusive") exclusiveWaiting.add(machine);
  }
  for (const a of waitingExclusive(view, null, ANY_MACHINE)) exclusiveWaiting.add(agentMachine(a));
  const waitingAgents = view.pendingRestingAgents
    ? [...view.find("agents", { status: "queued" }), ...view.pendingRestingAgents()]
    : view.find("agents", { status: ["queued", ...RESTING] });
  for (const a of waitingAgents) {
    if (agentMode(view, a) && (a.status === "queued" || (isResting(a) && (a.outbox.length > 0 || a.pendingAnswerRequestIds.length > 0)))) writableWaiting.add(agentMachine(a));
  }
  if (exclusiveWaiting.size === 0 && writableWaiting.size === 0) return [];
  const waiting = (set: Set<MachineKey>, machine: MachineKey) => set.has(ANY_MACHINE) || set.has(machine);
  return view.find("agents", { status: ["queued", ...RESTING] }).filter((a) => {
    if (!isResting(a)) return false;
    const machine = agentMachine(a);
    const mode = agentMode(view, a);
    const wanted = waiting(exclusiveWaiting, machine) ? mode !== null : waiting(writableWaiting, machine) && mode === "exclusive";
    return wanted && (a.sessionLoaded || view.find("processes", { agentId: a.id, ownerKind: "agent", status: "running" }).length > 0);
  });
}
