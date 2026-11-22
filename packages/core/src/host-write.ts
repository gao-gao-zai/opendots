// SPDX-License-Identifier: GPL-3.0-or-later
// Business file writes share a host-wide lease. Platform event/log/credential
// maintenance is deliberately outside this coordinator.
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
function stopCheckpoint(body: EffectBody, id: string): boolean {
  return body.type === "checkpoint.commit" && body.payload.agentId === id && body.payload.marker === "stop";
}

/** A queued effect is a waiter, never a live lease. Only explicit lifecycle
 * reservations and an already-started task's stop checkpoint inherit a lease. */
export function agentHoldsHostWriteLease(view: StateView, a: Agent): boolean {
  if (!agentHostWriteMode(a)) return false;
  if (a.sessionLoaded || view.find("processes", { agentId: a.id, status: "running" }).length > 0) return true;
  if (ACTIVE.has(a.status)) return true;
  return a.briefSent === true && view.effects({ status: ["pending", "running"], type: ["checkpoint.commit"] }).some((e) => stopCheckpoint(e.body, a.id));
}

export function hostWriteMode(view: StateView, body: EffectBody): HostWriteMode | null {
  const id = effectAgentId(body);
  const a = id ? view.get("agents", id) : null;
  if (body.type === "agent.start" || body.type === "agent.ensure_session") return a ? agentHostWriteMode(a) : null;
  if (!WRITING_EFFECTS.has(body.type)) return null;
  // These operations only touch validated managed roots, regardless of the
  // permissions used by the previous/future model session.
  if (body.type === "agent.environment.prepare" || body.type === "agent.environment.clean") return "shared";
  return a && agentHostWriteMode(a) === "exclusive" ? "exclusive" : "shared";
}
function waitingExclusive(view: StateView, except: string | null): Agent[] {
  return view.find("agents", { status: "queued", preset: "full_access" }, { orderBy: "queuedAt" })
    .filter((a) => a.id !== except && !a.spawnApprovalRequestId &&
      !["account_limited", "cost_cap", "work_order_budget", "platform_paused"].includes(a.queuedReason ?? "") &&
      !(a.executionKind === "host" && ["cleaning", "cleaned", "missing"].includes(a.hostEnvironment?.state ?? "")));
}
function incompatible(a: HostWriteMode, b: HostWriteMode | null): boolean {
  return b !== null && (a === "exclusive" || b === "exclusive");
}
function liveBlockers(view: StateView, mode: HostWriteMode, owner: string | null, effectId: string | null): string[] {
  const out: string[] = [];
  for (const a of view.find("agents", {})) {
    if (a.id !== owner && incompatible(mode, agentHostWriteMode(a)) && agentHoldsHostWriteLease(view, a)) out.push(`agent:${a.id}`);
  }
  for (const proc of view.find("processes", { status: "running" })) {
    if (owner && proc.agentId === owner) continue;
    const a = proc.agentId ? view.get("agents", proc.agentId) : null;
    const held = proc.ownerKind === "agent" ? (a ? agentHostWriteMode(a) : "exclusive") : a?.preset === "full_access" ? "exclusive" : "shared";
    if (incompatible(mode, held)) out.push(`process:${proc.id}`);
  }
  for (const e of view.effects({ status: ["running"] })) {
    if (e.effectId !== effectId && !(owner && effectAgentId(e.body) === owner) && incompatible(mode, hostWriteMode(view, e.body))) out.push(`effect:${e.effectId}`);
  }
  return out;
}
function isResting(a: Agent): boolean {
  return RESTING.has(a.status) || (a.status === "queued" && a.pendingIntent !== "start" && RESTING.has(a.queuedFrom ?? "idle"));
}
/** Deterministic scheduler reservation before starting/resuming an Agent. */
export function hostWriteBlockers(view: StateView, candidate: Agent): string[] {
  const mode = agentHostWriteMode(candidate);
  if (!mode) return [];
  const out = liveBlockers(view, mode, candidate.id, null);
  const inherited = !isResting(candidate) && candidate.status !== "queued" && agentHoldsHostWriteLease(view, candidate);
  if (inherited) return [...new Set(out)];
  const at = candidate.queuedAt ?? candidate.updatedAt;
  for (const e of view.effects({ status: ["pending"] })) {
    if (effectAgentId(e.body) === candidate.id || !incompatible(mode, hostWriteMode(view, e.body))) continue;
    // A predecessor's stop checkpoint retains its original lease through drain,
    // even when emitted after the exclusive request began waiting.
    const isFinishing = e.body.type === "checkpoint.commit" && e.body.payload.marker === "stop";
    if (isFinishing || e.createdAt <= at) out.push(`effect:${e.effectId}`);
  }
  const waiter = waitingExclusive(view, candidate.id).find((a) => {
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
  const owner = effectAgentId(effect.body);
  const a = owner ? view.get("agents", owner) : null;
  const out = liveBlockers(view, mode, owner, effect.effectId);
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
    if (e.effectId === effect.effectId || (owner && effectAgentId(e.body) === owner) || !incompatible(mode, hostWriteMode(view, e.body))) continue;
    if (e.createdAt < effect.createdAt || (e.createdAt === effect.createdAt && e.effectId < effect.effectId)) out.push(`effect:${e.effectId}`);
  }
  // Select the earliest barrier once. Its own preparation must drain before
  // later exclusive waiters; skipping it and searching again creates A↔B
  // dependency cycles when both workspaces need initialization.
  const waiter = waitingExclusive(view, null).find((w) => (w.queuedAt ?? w.updatedAt) < effect.createdAt);
  if (waiter && waiter.id !== owner && !workspaceDependency(effect.body, waiter)) out.push(`agent:${waiter.id}`);
  return [...new Set(out)];
}

/** Idle sessions have no right to begin another turn ahead of an exclusive
 * waiter. Their native thread survives; their entire process tree must exit. */
export function idleHostWritersToSuspend(view: StateView): Agent[] {
  const pendingWrites = view.effects({ status: ["pending"] }).map((e) => hostWriteMode(view, e.body));
  const exclusiveWaiting = waitingExclusive(view, null).length > 0 || pendingWrites.includes("exclusive");
  const writableWaiting = pendingWrites.some((m) => m !== null) || view.find("agents", {}).some((a) => agentHostWriteMode(a) &&
    (a.status === "queued" || (isResting(a) && (a.outbox.length > 0 || a.pendingAnswerRequestIds.length > 0))));
  if (!exclusiveWaiting && !writableWaiting) return [];
  return view.find("agents", {}).filter((a) => isResting(a) &&
    (exclusiveWaiting ? agentHostWriteMode(a) !== null : agentHostWriteMode(a) === "exclusive") &&
    (a.sessionLoaded || view.find("processes", { agentId: a.id, ownerKind: "agent", status: "running" }).length > 0));
}
