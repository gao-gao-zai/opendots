// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { ids, CODEX_CAPABILITIES, type Agent, type CommandBodyInput, type EffectRecord } from "@opendots/contracts";
import { Draft, hostEffectWriteBlockers, hostWriteBlockers, upcastEntity } from "../src/index.ts";
import { normalizeAgentTarget } from "../src/handlers/agent.ts";
import { HOST_UNCONFIRMED } from "../src/handlers/lifecycle.ts";
import { CoreSim } from "../src/testing.ts";
import { endTurn, MODEL, report, setup } from "./regress/helpers.ts";
import { enableClaude, ensureBuiltin } from "./m4-a-helpers.ts";

const owner = (id: string) => (e: EffectRecord) => "agentId" in e.body.payload && e.body.payload.agentId === id;
function create(s: CoreSim, preset: Agent["preset"] = "read_only", extra: Record<string, unknown> = {}): string {
  return (s.run("user", { type: "agent.create", payload: { target: { kind: "host" }, title: "电脑任务", brief: "查询磁盘容量", preset, ...extra } } as CommandBodyInput).result as { agentId: string }).agentId;
}
function prepare(s: CoreSim, id: string): void {
  s.succeed(s.one("agent.environment.prepare", owner(id)), { environmentGeneration: s.get("agents", id).hostEnvironment!.generation });
}
function bootHost(s: CoreSim, id: string, processId?: string): void {
  const a = s.get("agents", id);
  s.succeed(s.one("agent.start", owner(id)), { nativeThreadId: `thread-${id}`, processId: processId ?? "", headCommit: null, environmentGeneration: a.hostEnvironment!.generation });
  if (processId) processStarted(s, id, processId);
}
function processStarted(s: CoreSim, id: string, processId: string, kind: "agent" | "check_run" = "agent"): void {
  s.run("process", { type: "process.started", payload: { processId, ownerKind: kind, ownerId: id, agentId: id, generation: s.get("agents", id).generation, pid: 42, startedAtOs: "test", commandLine: "fake", container: "test" } });
}
function finish(s: CoreSim, id: string): void { report(s, id); endTurn(s, id); }
let mutation = 0;
function patch(s: CoreSim, id: string, fields: Partial<Agent>): void {
  const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
  d.put("agents", { ...s.get("agents", id), ...fields });
  s.state.apply(d.output(), `cmd:host-mutate:${++mutation}`, s.now);
}
function dot(s: CoreSim, allowHostAgents = true, toolsetVersion = 6): string {
  const id = (s.run("user", { type: "dot.create", payload: { name: "电脑助手", model: MODEL, allowHostAgents, permissionCeiling: "full_access" } }).result as { dotId: string }).dotId;
  const rotate = s.one("dot.session.rotate");
  s.run("runtime", { type: "dot.session.rotated", payload: { dotId: id, oldSessionId: null, newSession: { nonce: "host1234", systemPrompt: "sys", tools: [], toolsetVersion } } });
  s.succeed(rotate);
  return id;
}
function spawn(s: CoreSim, dotId: string, extra: Record<string, unknown> = {}) {
  return s.try("dot", { type: "agent.spawn", payload: { dotId, target: { kind: "host" }, title: "查盘", brief: "查盘", preset: "read_only", ...extra } } as CommandBodyInput);
}

describe("explicit execution target and authorization", () => {
  it("never infers host from absent or invalid legacy workspace", () => {
    expect(() => normalizeAgentTarget({})).toThrow("必须明确");
    expect(() => normalizeAgentTarget({ target: { kind: "host" }, workspaceId: "ws" })).toThrow("只能给一个");
    expect(normalizeAgentTarget({ workspaceId: "ws" })).toEqual({ kind: "workspace", workspaceId: "ws" });
    expect(() => upcastEntity("agents", { id: "bad", workspaceId: null } as never)).toThrow("不能推断");
    const a = upcastEntity("agents", { id: "old", workspaceId: "ws", preset: "read_only" } as never);
    expect(a).toMatchObject({ executionKind: "workspace", hostEnvironment: null, capabilities: { execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false } } });
  });
  it("completes without any project, workspace, Git, check or scope effect", () => {
    const s = new CoreSim(); const id = create(s);
    expect(s.get("agents", id)).toMatchObject({ executionKind: "host", workspaceId: null, queuedReason: "host_environment", hostEnvironment: { generation: 1, state: "preparing" } });
    expect(s.pending("agent.start")).toHaveLength(0);
    prepare(s, id); bootHost(s, id); finish(s, id);
    expect(s.get("agents", id)).toMatchObject({ status: "completed", startCommit: null, nativeThreadEnvironmentGeneration: 1 });
    expect(s.state.find("projects", {})).toHaveLength(0); expect(s.state.find("workspaces", {})).toHaveLength(0); expect(s.state.find("checkRuns", {})).toHaveLength(0);
    expect([...s.state.effectRows.values()].some((e) => /^(checkpoint\.|scope_check\.|check_run\.|conflict_check\.|workspace\.)/.test(e.body.type))).toBe(false);
    const note = s.state.find("notifications", { agentId: id, kind: "agent_update" })[0]!.body;
    expect(note).toContain("电脑任务"); expect(note).not.toContain("未声明改动范围");
  });
  it("requires the user's host grant and V6, preserving specialist/chief roles", () => {
    for (const [allow, version, code] of [[false, 6, "forbidden"], [true, 5, "invalid_state"]] as const) {
      const s = new CoreSim(); expect(spawn(s, dot(s, allow, version))).toMatchObject({ ok: false, code });
    }
    const s = new CoreSim(); const dotId = dot(s); const r = spawn(s, dotId);
    expect(r).toMatchObject({ ok: true });
    expect(s.get("dots", dotId).projectIds).toEqual([]);
    expect(s.try("dot", { type: "dot.update", payload: { dotId, allowHostAgents: true } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "dot.create", payload: { name: "总", role: "chief", model: MODEL, allowHostAgents: true } })).toMatchObject({ ok: false, code: "bad_request" });
  });
  it("rejects workspace-only parameters and unverified host drivers", () => {
    const s = new CoreSim();
    for (const extra of [{ changeScope: ["**"] }, { allowSharedWrite: true }]) {
      expect(s.try("user", { type: "agent.create", payload: { target: { kind: "host" }, title: "t", brief: "b", preset: "read_only", ...extra } })).toMatchObject({ ok: false, code: "bad_request" });
    }
    ensureBuiltin(s);
    enableClaude(s, { capabilities: { ...CODEX_CAPABILITIES, execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false } } });
    expect(s.try("user", { type: "agent.create", payload: { target: { kind: "host" }, title: "t", brief: "b", preset: "read_only", runtimeId: "rt:claude" } })).toMatchObject({ ok: false, code: "invalid_state" });
  });
  it("requires full-access approval before preparing and does not re-prompt read-only", () => {
    const s = new CoreSim(); const dotId = dot(s); const r = spawn(s, dotId, { preset: "full_access" });
    expect(r).toMatchObject({ ok: true }); if (!r.ok) return;
    const result = r.result as { agentId: string; approvalRequestId: string };
    expect(s.pending("agent.environment.prepare")).toHaveLength(0);
    s.run("user", { type: "request.respond", payload: { requestId: result.approvalRequestId, by: "user", optionId: "approve" } });
    expect(s.pending("agent.environment.prepare", owner(result.agentId))).toHaveLength(1);
  });
  it("host handover uses host permission and V6 without requiring a project", () => {
    const s = new CoreSim(); const id = create(s); const dotId = dot(s);
    s.run("user", { type: "agent.handover", payload: { agentId: id, dotId } });
    expect(s.get("agents", id).dotId).toBe(dotId);
    expect(s.state.find("deliveries", { agentId: id, kind: "agent_handover" })[0]?.text).toContain("电脑任务");
  });
});

describe("host environment lifecycle", () => {
  it("retries the same preparation and ignores obsolete environment results", () => {
    const s = new CoreSim(); const id = create(s); const first = s.one("agent.environment.prepare");
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentHostAgents: 2 } } });
    expect(s.pending("agent.environment.prepare")).toHaveLength(1);
    patch(s, id, { hostEnvironment: { generation: 2, state: "preparing", error: null } });
    s.succeed(first, { environmentGeneration: 1 });
    expect(s.get("agents", id).hostEnvironment).toMatchObject({ generation: 2, state: "preparing" });
    expect(s.pending("agent.start")).toHaveLength(0);
  });
  it("marks missing directories as blocked and never silently recreates", () => {
    const s = new CoreSim(); const id = create(s); prepare(s, id);
    s.fail(s.one("agent.start"), "directory missing", { failureKind: "environment_missing", message: "directory missing" });
    expect(s.get("agents", id)).toMatchObject({ status: "failed", hostEnvironment: { state: "missing" } });
    s.run("user", { type: "agent.message.send", payload: { agentId: id, from: "user", text: "继续" } });
    expect(s.pending("agent.environment.prepare")).toHaveLength(0); expect(s.pending("agent.start")).toHaveLength(0);
  });
  it("rejects clearing live work and preserves files on archive", () => {
    const s = new CoreSim(); const id = create(s); prepare(s, id); bootHost(s, id, "process-live"); finish(s, id);
    expect(s.try("user", { type: "agent.environment.clean", payload: { agentId: id } })).toMatchObject({ ok: false, code: "conflict" });
    s.run("user", { type: "agent.archive", payload: { agentId: id } });
    expect(s.get("agents", id)).toMatchObject({ status: "archived", hostEnvironment: { generation: 1, state: "ready" } });
    expect(s.pending("agent.environment.clean")).toHaveLength(0);
  });
  it("cleans a specific generation and reopens into a new native session with continuation", () => {
    const s = new CoreSim(); const id = create(s); prepare(s, id); bootHost(s, id); finish(s, id);
    s.run("user", { type: "agent.stop", payload: { agentId: id, by: "user" } });
    s.succeed(s.one("process.terminate"), { terminated: [] });
    s.run("user", { type: "agent.environment.clean", payload: { agentId: id } });
    const clean = s.one("agent.environment.clean");
    expect(clean.body.payload).toMatchObject({ agentId: id, environmentGeneration: 1 });
    expect(s.try("user", { type: "agent.reopen", payload: { agentId: id } })).toMatchObject({ ok: false, code: "conflict" });
    s.succeed(clean, { environmentGeneration: 1 });
    s.run("user", { type: "agent.reopen", payload: { agentId: id } });
    expect(s.get("agents", id)).toMatchObject({ nativeThreadId: null, nativeThreadEnvironmentGeneration: null, hostEnvironment: { generation: 2, state: "preparing" } });
    s.run("user", { type: "agent.message.send", payload: { agentId: id, from: "user", text: "核实后继续" } });
    prepare(s, id);
    const start = s.one("agent.start");
    expect((start.body.payload as { text: string }).text).toContain("不是重新执行指令");
    expect(s.pending("agent.ensure_session")).toHaveLength(0);
  });
  it("cleaning failure remains explicit and can be retried without advancing generation", () => {
    const s = new CoreSim(); const id = create(s); prepare(s, id); bootHost(s, id); finish(s, id);
    s.run("user", { type: "agent.stop", payload: { agentId: id, by: "user" } }); s.succeed(s.one("process.terminate"), { terminated: [] });
    s.run("user", { type: "agent.environment.clean", payload: { agentId: id } }); s.fail(s.one("agent.environment.clean"), "busy");
    expect(s.get("agents", id).hostEnvironment).toMatchObject({ state: "cleaning", generation: 1, error: "busy" });
    s.run("user", { type: "agent.environment.clean", payload: { agentId: id } });
    expect(s.one("agent.environment.clean").body.payload).toMatchObject({ environmentGeneration: 1 });
  });
  it("restart never replays an ambiguously started host brief", () => {
    const s = new CoreSim(); const id = create(s); prepare(s, id);
    s.run("runtime", { type: "runtime.reconcile", payload: { startedAt: s.now } });
    expect(s.get("agents", id)).toMatchObject({ status: "interrupted", briefSent: true });
    expect(s.pending("agent.start")).toHaveLength(0);
    s.run("user", { type: "agent.message.send", payload: { agentId: id, from: "user", text: "核实状态" } });
    expect((s.one("agent.start").body.payload as { text: string }).text).toContain("禁止自动重放");
  });
  it("marks unfinished host commands as result unconfirmed after a crash", () => {
    const s = new CoreSim(); const id = create(s); prepare(s, id); bootHost(s, id, "process-crash");
    s.ingest(id, { type: "item.updated", turnId: s.get("agents", id).currentTurnId, item: { id: "command-inflight", nativeId: "cmd", type: "command", status: "in_progress", command: "fake-change", output: null, text: null, cwd: null, exitCode: null, files: null, requestId: null } });
    s.run("process", { type: "process.exited", payload: { processId: "process-crash", exitCode: 1 } });
    expect(s.get("items", "command-inflight")).toMatchObject({ status: "failed", outputTail: HOST_UNCONFIRMED });
  });
});

describe("host-wide shared and exclusive leases", () => {
  it("keeps read-only tasks parallel and applies a separate host concurrency limit", () => {
    const { s, rootWs } = setup({ maxAgents: 4 }); const host = create(s); prepare(s, host); bootHost(s, host);
    const next = create(s);
    expect(s.get("agents", next).queuedReason).toBe("host_concurrency");
    const project = (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "p", brief: "p", preset: "read_only" } }).result as { agentId: string }).agentId;
    expect(s.get("agents", project).status).toBe("starting");
  });
  it("suspends idle writers but retains the lease until every child exits", () => {
    const s = new CoreSim(); s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 4, maxConcurrentHostAgents: 4 } } });
    const shared = create(s, "workspace_write"); prepare(s, shared); bootHost(s, shared, "parent"); finish(s, shared);
    processStarted(s, shared, "child", "check_run");
    const exclusive = create(s, "full_access");
    expect(s.get("agents", exclusive).queuedReason).toBe("host_write_lock");
    const close = s.one("agent.close_idle", owner(shared));
    s.succeed(close); expect(s.get("agents", shared).sessionLoaded).toBe(true);
    s.run("process", { type: "process.exited", payload: { processId: "parent", exitCode: 0, terminateReason: "idle_close" } });
    expect(hostWriteBlockers(s.state, s.get("agents", exclusive))).toContain(`agent:${shared}`);
    s.run("process", { type: "process.exited", payload: { processId: "child", exitCode: 0, terminateReason: "idle_close" } });
    expect(s.pending("agent.environment.prepare", owner(exclusive))).toHaveLength(1);
  });
  it("lets an existing shared Agent finish while a queued exclusive blocks newcomers", () => {
    const s = new CoreSim(); s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 4, maxConcurrentHostAgents: 4 } } });
    const shared = create(s, "workspace_write"); prepare(s, shared); bootHost(s, shared, "existing");
    s.advance(1); const exclusive = create(s, "full_access"); s.advance(1); const newcomer = create(s, "workspace_write");
    expect(s.get("agents", newcomer).queuedReason).toBe("host_write_lock");
    const effect: Pick<EffectRecord, "effectId" | "body" | "createdAt"> = { effectId: "finishing", createdAt: s.now, body: { type: "checkpoint.commit", payload: { agentId: shared, workspaceId: "ws", turnId: "turn", turnOrdinal: 0, marker: "turn" } } };
    expect(hostEffectWriteBlockers(s.state, effect)).toEqual([]);
    expect(hostWriteBlockers(s.state, s.get("agents", exclusive))).toContain(`agent:${shared}`);
  });
  it("drains pending project write effects before an exclusive and prevents equal-time deadlock", () => {
    const { s, rootWs } = setup({ maxAgents: 4 });
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    d.effect({ type: "workspace.remove", payload: { workspaceId: rootWs } }); s.state.apply(d.output(), "cmd:pending-project-write", s.now);
    const exclusive = create(s, "full_access"); const effect = s.one("workspace.remove");
    expect(s.get("agents", exclusive).queuedReason).toBe("host_write_lock");
    expect(hostEffectWriteBlockers(s.state, effect)).toEqual([]);
    s.succeed(effect); s.advance(1); s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentHostAgents: 2 } } });
    expect(s.pending("agent.environment.prepare", owner(exclusive))).toHaveLength(1);
  });
  it("serializes exclusive Agents created at the same timestamp", () => {
    const s = new CoreSim(); s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentHostAgents: 4 } } });
    const first = create(s, "full_access"); const second = create(s, "full_access");
    expect(s.pending("agent.environment.prepare", owner(first))).toHaveLength(1);
    expect(s.pending("agent.environment.prepare", owner(second))).toHaveLength(0);
    prepare(s, first); expect(s.get("agents", first).status).toBe("starting");
    expect(s.get("agents", second).queuedReason).toBe("host_write_lock");
  });
});

describe("lease coordinator deadlock and fairness regressions", () => {
  function effect(s: CoreSim, body: EffectRecord["body"]): EffectRecord {
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    const id = d.effect(body); s.state.apply(d.output(), `cmd:host-effect:${++mutation}`, s.now);
    return s.state.effectRows.get(id)!;
  }
  it("an exclusive owner's finishing drains before an earlier unstarted shared effect", () => {
    const s = new CoreSim(); const id = create(s, "full_access"); prepare(s, id); bootHost(s, id);
    const init = effect(s, { type: "workspace.init", payload: { workspaceId: "ws", checkRunId: "check" } });
    s.advance(1);
    const checkpoint = effect(s, { type: "checkpoint.commit", payload: { agentId: id, workspaceId: "ws", turnId: "turn", turnOrdinal: 1, marker: "turn" } });
    expect(hostEffectWriteBlockers(s.state, checkpoint)).toEqual([]);
    expect(hostEffectWriteBlockers(s.state, init)).toContain(`agent:${id}`);
  });
  it("preparing an exclusive waiter's workspace is an allowed dependency", () => {
    const { s, projectId } = setup();
    s.run("user", { type: "command_config.propose", payload: { projectId, kind: "init", name: "init", commandLine: "fake-init" } });
    const req = s.state.find("requests", { kind: "command_config_approval" })[0]!;
    s.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve" } });
    const ws = (s.run("user", { type: "workspace.create", payload: { projectId } }).result as { workspaceId: string }).workspaceId;
    const a = (s.run("user", { type: "agent.create", payload: { workspaceId: ws, title: "full", brief: "task", preset: "full_access" } }).result as { agentId: string }).agentId;
    s.advance(1);
    s.succeed(s.one("workspace.create_worktree"), { path: "/tmp/fake-worktree", branch: "test", headCommit: "head" });
    const init = s.one("workspace.init");
    expect(s.get("agents", a).queuedReason).toBe("workspace_not_ready");
    expect(hostEffectWriteBlockers(s.state, init)).toEqual([]);
  });
  it("pending cleanup by a stopped full-access Agent is shared and does not block active finishing", () => {
    const s = new CoreSim(); s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 4, maxConcurrentHostAgents: 4 } } });
    const active = create(s, "workspace_write"); prepare(s, active); bootHost(s, active);
    const stopped = create(s, "full_access"); patch(s, stopped, { status: "stopped", briefSent: false, queuedReason: null });
    const clean = effect(s, { type: "agent.environment.clean", payload: { agentId: stopped, environmentGeneration: 1 } });
    s.advance(1);
    const checkpoint = effect(s, { type: "checkpoint.commit", payload: { agentId: active, workspaceId: "ws", turnId: "turn", turnOrdinal: 1, marker: "turn" } });
    expect(hostEffectWriteBlockers(s.state, clean)).toEqual([]);
    expect(hostEffectWriteBlockers(s.state, checkpoint)).toEqual([]);
  });
  it("an idle writer's queued message cannot cancel suspension and jump an exclusive waiter", () => {
    const s = new CoreSim(); s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 4, maxConcurrentHostAgents: 4 } } });
    const shared = create(s, "workspace_write"); prepare(s, shared); bootHost(s, shared, "idle-writer"); finish(s, shared);
    s.advance(1); const exclusive = create(s, "full_access");
    const closing = s.one("agent.close_idle", owner(shared));
    s.advance(1); s.run("user", { type: "agent.message.send", payload: { agentId: shared, from: "user", text: "再做一轮" } });
    expect(s.get("agents", shared)).toMatchObject({ status: "queued", queuedReason: "host_write_lock" });
    expect(s.state.effectRows.get(closing.effectId)?.status).toBe("pending");
    expect(s.pending("agent.send", owner(shared))).toHaveLength(0);
    s.run("process", { type: "process.exited", payload: { processId: "idle-writer", exitCode: 0, terminateReason: "idle_close" } });
    expect(s.pending("agent.environment.prepare", owner(exclusive))).toHaveLength(1);
  });
  it("orders independent pending incompatible effects deterministically at equal timestamps", () => {
    const s = new CoreSim(); const full = create(s, "full_access");
    s.state.setEffectStatus(s.one("agent.environment.prepare").effectId, "cancelled", s.now);
    patch(s, full, { status: "stopped", briefSent: false });
    const init = effect(s, { type: "workspace.init", payload: { workspaceId: "ws", checkRunId: "check" } });
    const exclusive = effect(s, { type: "checkpoint.commit", payload: { agentId: full, workspaceId: "ws", turnId: "turn", turnOrdinal: 1, marker: "turn" } });
    expect(hostEffectWriteBlockers(s.state, init)).toEqual([]);
    expect(hostEffectWriteBlockers(s.state, exclusive)).toEqual([`effect:${init.effectId}`]);
  });
  it("does not allow non-Codex shared sessions to expand native permissions in place", () => {
    const { s, rootWs } = setup();
    const id = (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "limited", brief: "b", preset: "workspace_write" } }).result as { agentId: string }).agentId;
    s.succeed(s.one("agent.start"), { nativeThreadId: "thread", processId: "", headCommit: null });
    patch(s, id, { driver: "claude" });
    s.ingest(id, { type: "request.updated", turnId: s.get("agents", id).currentTurnId, request: { id: "req:claude:limited:1:1", kind: "agent_approval", status: "pending", nativeMethod: "can_use_tool", nativeParams: { toolName: "Bash" }, title: "扩大写入", body: "request", hasFullText: true, isBlocking: true, options: [{ id: "allow", label: "允许" }, { id: "deny", label: "拒绝" }], itemNativeId: null } });
    expect(s.try("user", { type: "request.respond", payload: { requestId: "req:claude:limited:1:1", by: "user", optionId: "allow" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "request.respond", payload: { requestId: "req:claude:limited:1:1", by: "user", optionId: "deny" } })).toMatchObject({ ok: true });
  });
});

describe("restart keeps unconfirmed process-tree leases", () => {
  it("only acknowledges cleaned IDs and blocks both the old Agent and new exclusives on a residual child", () => {
    const s = new CoreSim(); s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 4, maxConcurrentHostAgents: 4 } } });
    const shared = create(s, "workspace_write"); prepare(s, shared); bootHost(s, shared, "confirmed-parent"); processStarted(s, shared, "unconfirmed-child", "check_run");
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, cleanedProcessIds: ["confirmed-parent"] } });
    expect(s.get("processes", "confirmed-parent").status).toBe("exited");
    expect(s.get("processes", "unconfirmed-child").status).toBe("running");
    expect(s.get("agents", shared)).toMatchObject({ status: "interrupted", sessionLoaded: false });
    s.run("user", { type: "agent.message.send", payload: { agentId: shared, from: "user", text: "核实后续跑" } });
    expect(s.get("agents", shared).queuedReason).toBe("host_write_lock");
    expect(s.pending("agent.ensure_session")).toHaveLength(0);
    s.advance(1); const exclusive = create(s, "full_access");
    expect(hostWriteBlockers(s.state, s.get("agents", exclusive))).toContain("process:unconfirmed-child");
    s.run("process", { type: "process.exited", payload: { processId: "unconfirmed-child", exitCode: 0, terminateReason: "restart_cleanup" } });
    expect(s.pending("agent.environment.prepare", owner(exclusive))).toHaveLength(1);
  });
  it("keeps unowned project-effect process records blocking exclusivity after its effect is cancelled", () => {
    const s = new CoreSim();
    s.run("process", { type: "process.started", payload: { processId: "residual-init", ownerKind: "workspace", ownerId: "ws", agentId: null, generation: 0, pid: 43, startedAtOs: "test", commandLine: "fake-init", container: "test" } });
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, cleanedProcessIds: [] } });
    const full = create(s, "full_access");
    expect(s.get("agents", full).queuedReason).toBe("host_write_lock");
    expect(s.pending("agent.environment.prepare")).toHaveLength(0);
    s.run("process", { type: "process.exited", payload: { processId: "residual-init", exitCode: 0, terminateReason: "restart_cleanup" } });
    expect(s.pending("agent.environment.prepare", owner(full))).toHaveLength(1);
  });
  it("does not let a lost owner checkpoint while its own old process tree remains", () => {
    const s = new CoreSim(); const id = create(s, "workspace_write"); prepare(s, id); bootHost(s, id, "lost-owner");
    patch(s, id, { status: "finishing", sessionLoaded: false });
    const body = { type: "checkpoint.commit" as const, payload: { agentId: id, workspaceId: "ws", turnId: "turn", turnOrdinal: 1, marker: "stop" as const } };
    expect(hostEffectWriteBlockers(s.state, { effectId: "checkpoint-after-crash", body, createdAt: s.now })).toContain("process:lost-owner");
  });
});

describe("additional host environment safety", () => {
  it("explicitly reopens a missing environment even after a message queued on the blockage", () => {
    const s = new CoreSim(); const id = create(s); prepare(s, id);
    s.fail(s.one("agent.start"), "missing", { failureKind: "environment_missing", message: "missing" });
    s.run("user", { type: "agent.message.send", payload: { agentId: id, from: "user", text: "核实后继续" } });
    expect(s.get("agents", id).status).toBe("queued");
    s.run("user", { type: "agent.reopen", payload: { agentId: id } });
    expect(s.get("agents", id).hostEnvironment).toMatchObject({ generation: 2, state: "preparing" });
    expect(s.one("agent.environment.prepare").body.payload).toMatchObject({ environmentGeneration: 2 });
  });
  it("rejects a successful native session result bound to another environment", () => {
    const s = new CoreSim(); const id = create(s); prepare(s, id);
    s.succeed(s.one("agent.start"), { nativeThreadId: "wrong-env", processId: "", headCommit: null, environmentGeneration: 99 });
    expect(s.get("agents", id)).toMatchObject({ status: "failed", nativeThreadId: null, nativeThreadEnvironmentGeneration: null, sessionLoaded: false });
    expect(s.get("agentTurns", s.get("agents", id).currentTurnId!).status).toBe("failed");
    expect(s.pending("process.terminate")).toHaveLength(1);
  });
});

describe("host grant and suspension follow-through", () => {
  it("admin API tokens cannot enable a Dot's user-controlled host scope", () => {
    const s = new CoreSim(); const dotId = dot(s, false);
    const tokenId = (s.run("user", { type: "api_token.create", payload: { name: "admin", scope: "admin" } }).result as { tokenId: string }).tokenId;
    s.run("client", { type: "api_token.claim", payload: { tokenId, tokenHash: "f".repeat(64) } }, ids.apiTokenClaim(tokenId));
    const r = s.try("client", { type: "dot.update", payload: { dotId, allowHostAgents: true } }, ids.clientApiCommand(tokenId, "host-scope"));
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.get("dots", dotId).allowHostAgents).toBe(false);
  });
  it("suspends an idle exclusive owner to let a queued project write effect progress", () => {
    const s = new CoreSim(); const full = create(s, "full_access"); prepare(s, full); bootHost(s, full); finish(s, full);
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    const id = d.effect({ type: "workspace.init", payload: { workspaceId: "ws", checkRunId: "check" } });
    s.state.apply(d.output(), "cmd:queued-write-after-exclusive", s.now);
    const init = s.state.effectRows.get(id)!;
    expect(hostEffectWriteBlockers(s.state, init)).toContain(`agent:${full}`);
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentHostAgents: 2 } } });
    s.succeed(s.one("agent.close_idle", owner(full)));
    expect(hostEffectWriteBlockers(s.state, init)).toEqual([]);
    expect(s.pending("agent.close_idle")).toHaveLength(0);
  });
  it("failed termination keeps an unrecorded live session stopping and holding its lease", () => {
    const s = new CoreSim(); const shared = create(s, "workspace_write"); prepare(s, shared); bootHost(s, shared); finish(s, shared);
    s.run("user", { type: "agent.stop", payload: { agentId: shared, by: "user" } });
    s.fail(s.one("process.terminate"), "tree termination unconfirmed");
    expect(s.get("agents", shared)).toMatchObject({ status: "stopping", sessionLoaded: true });
    const full = create(s, "full_access");
    expect(hostWriteBlockers(s.state, s.get("agents", full))).toContain(`agent:${shared}`);
  });
});

describe("host launch acknowledgement races", () => {
  it("does not replay the system brief when process exit precedes the failed start acknowledgement", () => {
    const s = new CoreSim(); const id = create(s, "workspace_write", { brief: "删除一次指定的临时文件" }); prepare(s, id);
    const start = s.one("agent.start", owner(id));
    processStarted(s, id, "exit-before-start-result");
    s.run("process", { type: "process.exited", payload: { processId: "exit-before-start-result", exitCode: 1 } });
    expect(s.get("agents", id)).toMatchObject({ status: "failed", briefSent: true, pendingIntent: null });
    s.fail(start, "startup acknowledgement lost");
    s.run("user", { type: "agent.message.send", payload: { agentId: id, from: "user", text: "先核实结果，不要重跑" } });
    const text = (s.one("agent.start", owner(id)).body.payload as { text: string }).text;
    expect(text.startsWith("删除一次指定的临时文件")).toBe(false);
    expect(text).toContain("不是重新执行指令"); expect(text).toContain("先核实结果，不要重跑");
  });
});

describe("per-step approval sessions are still potential writers", () => {
  it("keeps a Claude ask session's shared lease until it is actually stopped", () => {
    const { s, rootWs } = setup({ maxAgents: 4 }); ensureBuiltin(s); enableClaude(s);
    const ask = (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "逐步审批", brief: "wait", preset: "ask", runtimeId: "rt:claude" } }).result as { agentId: string }).agentId;
    expect(s.get("agents", ask)).toMatchObject({ preset: "ask", status: "starting" });
    const full = create(s, "full_access");
    expect(s.get("agents", full).queuedReason).toBe("host_write_lock");
    expect(hostWriteBlockers(s.state, s.get("agents", full))).toContain(`agent:${ask}`);
  });
});

describe("multiple exclusive waiters keep a single fairness barrier", () => {
  it("drains the first exclusive's workspace initialization before considering later waiters", () => {
    const { s, projectId } = setup({ maxAgents: 4 });
    s.run("user", { type: "command_config.propose", payload: { projectId, kind: "init", name: "init", commandLine: "fake-init" } });
    const req = s.state.find("requests", { kind: "command_config_approval" })[0]!;
    s.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve" } });
    const wsA = (s.run("user", { type: "workspace.create", payload: { projectId, shortName: "first" } }).result as { workspaceId: string }).workspaceId;
    const wsB = (s.run("user", { type: "workspace.create", payload: { projectId, shortName: "second" } }).result as { workspaceId: string }).workspaceId;
    const first = (s.run("user", { type: "agent.create", payload: { workspaceId: wsA, title: "first", brief: "a", preset: "full_access" } }).result as { agentId: string }).agentId;
    s.advance(1);
    const second = (s.run("user", { type: "agent.create", payload: { workspaceId: wsB, title: "second", brief: "b", preset: "full_access" } }).result as { agentId: string }).agentId;
    s.advance(1);
    for (const ws of [wsA, wsB]) s.succeed(s.one("workspace.create_worktree", (e) => e.body.type === "workspace.create_worktree" && e.body.payload.workspaceId === ws), { path: `/tmp/${ws}`, branch: ws, headCommit: "head" });
    const initA = s.one("workspace.init", (e) => e.body.type === "workspace.init" && e.body.payload.workspaceId === wsA);
    const initB = s.one("workspace.init", (e) => e.body.type === "workspace.init" && e.body.payload.workspaceId === wsB);
    expect(hostEffectWriteBlockers(s.state, initA)).toEqual([]);
    expect(hostEffectWriteBlockers(s.state, initB)).toContain(`agent:${first}`);
    s.succeed(initA, { status: "passed", results: [], artifacts: [], message: null });
    expect(s.get("agents", first).status).toBe("starting");
    expect(s.get("agents", second).queuedReason).toBe("workspace_not_ready");
  });
  it("lets an earlier host exclusive finish its own delayed environment preparation", () => {
    const s = new CoreSim(); s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentHostAgents: 4 } } });
    const first = create(s, "full_access");
    s.state.setEffectStatus(s.one("agent.environment.prepare", owner(first)).effectId, "cancelled", s.now);
    s.advance(1); const second = create(s, "full_access");
    s.advance(1);
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    const id = d.effect({ type: "agent.environment.prepare", payload: { agentId: first, environmentGeneration: 1 } });
    s.state.apply(d.output(), "cmd:delayed-first-host-prepare", s.now);
    expect(hostEffectWriteBlockers(s.state, s.state.effectRows.get(id)!)).toEqual([]);
    expect(s.get("agents", second).queuedReason).toBe("host_write_lock");
  });
});

describe("structured native permission boundaries", () => {
  function approval(driver: "acp" | "claude", nativeParams: Record<string, unknown>, optionId = "allow-once", itemNativeId: string | null = null) {
    const { s, rootWs } = setup({ maxAgents: 4 });
    const id = (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "permission", brief: "wait", preset: "workspace_write" } }).result as { agentId: string }).agentId;
    s.succeed(s.one("agent.start"), { nativeThreadId: "thread", processId: "", headCommit: null }); patch(s, id, { driver });
    const requestId = `req:${driver}:structured:1:1`;
    s.ingest(id, { type: "request.updated", turnId: s.get("agents", id).currentTurnId, request: { id: requestId, kind: "agent_approval", status: "pending", nativeMethod: driver === "acp" ? "session/request_permission" : "can_use_tool", nativeParams, title: "native permission", body: "tool grant", hasFullText: true, isBlocking: true, options: [{ id: optionId, label: "允许一次" }, { id: "deny", label: "拒绝" }], itemNativeId } });
    return { s, id, respond: () => s.try("user", { type: "request.respond", payload: { requestId, by: "user", optionId } }) };
  }
  it("allows a structured ACP read permission once, without changing the preset", () => {
    const { s, id, respond } = approval("acp", { toolCall: { toolCallId: "read", kind: "read", rawInput: { path: "README.md" } }, options: [{ optionId: "opaque-yes", kind: "allow_once" }] }, "opaque-yes");
    expect(respond()).toMatchObject({ ok: true });
    expect(s.get("agents", id).preset).toBe("workspace_write");
    expect(s.one("agent.respond").body.payload).toMatchObject({ response: { kind: "decision", optionId: "opaque-yes" } });
  });
  it("rejects a claimed read permission that contradicts the recorded command tool", () => {
    const nativeId = "native-command-id";
    const { s, id, respond } = approval("acp", { toolCall: { toolCallId: "shell", kind: "read" }, options: [{ optionId: "allow-once", kind: "allow_once" }] }, "allow-once", nativeId);
    s.ingest(id, { type: "item.updated", turnId: s.get("agents", id).currentTurnId, item: { id: "contradictory-command", nativeId, type: "command", status: "in_progress", command: "arbitrary shell", output: null, text: null, cwd: null, exitCode: null, files: null, requestId: null } });
    expect(respond()).toMatchObject({ ok: false, code: "forbidden" });
  });
  it("does not guess shell safety from either read-looking or install command text", () => {
    for (const command of ["cat README.md", "npm install left-pad"]) {
      const { respond } = approval("acp", { toolCall: { toolCallId: "shell", kind: "execute", rawInput: { command } }, options: [{ optionId: "allow-once", kind: "allow_once" }] });
      expect(respond()).toMatchObject({ ok: false, code: "forbidden" });
    }
  });
  it("allows known Claude read tools and the platform report MCP, while refusing permission updates", () => {
    expect(approval("claude", { toolName: "Read", input: { file_path: "README.md" }, suggestions: [] }, "allow").respond()).toMatchObject({ ok: true });
    expect(approval("claude", { toolName: "mcp__opendots_agent__submit_report", input: { summary: "done" }, suggestions: [] }, "allow").respond()).toMatchObject({ ok: true });
    expect(approval("claude", { toolName: "Read", input: { file_path: "README.md" }, suggestions: [{ type: "addDirectories", directories: ["/"] }] }, "allow").respond()).toMatchObject({ ok: false, code: "forbidden" });
    expect(approval("claude", { toolName: "mcp__unrelated__submit_report", input: {} }, "allow").respond()).toMatchObject({ ok: false, code: "forbidden" });
  });
  it("keeps a rules-only read-only session under a shared lease, without claiming OS isolation", () => {
    const { s, rootWs } = setup({ maxAgents: 4 });
    const id = (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "rules-only read", brief: "read", preset: "read_only" } }).result as { agentId: string }).agentId;
    patch(s, id, { driver: "acp" });
    const full = create(s, "full_access");
    expect(hostWriteBlockers(s.state, s.get("agents", full))).toContain(`agent:${id}`);
    expect(s.get("agents", full).queuedReason).toBe("host_write_lock");
  });
});
