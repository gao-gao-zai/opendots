// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 K4 块（m7-spec 4.4～4.6、4.11、3.5、11.2）：断线（machine.link）、重连清理（machine.cleaned）、放弃进程、
// 进程记录占写锁、machine_unavailable、主机写入租约按机器、电脑任务并发按机器、身份变了。
import { describe, expect, it } from "vitest";
import { GIT_OK_FACTS } from "./m7-git-facts.ts";
import {
  CODEX_CAPABILITIES,
  remoteProcessContainer,
  remoteRuntimeId,
  type AgentRuntime,
  type CommandBodyInput,
  type EffectBody,
  type Machine,
  type MachineFacts,
} from "@opendots/contracts";
import { EffectMachineUnknown, effectMachineId, hostEffectWriteBlockers, hostWriteBlockers } from "../src/host-write.ts";
import { builtinRuntime } from "../src/handlers/runtime-records.ts";
import { CoreSim } from "../src/testing.ts";
import { managedCheckpointProblem, managedSources } from "../src/index.ts";
import { boot, deliveries, endTurn, report, setup, spawn } from "./regress/helpers.ts";

const KEY_A = `SHA256:${"A".repeat(43)}`;
const BOOT = "b".repeat(32);
const ID_A = { machineIdHash: "a".repeat(64), uid: 1000 };
const ID_B = { machineIdHash: "c".repeat(64), uid: 1000 };

function createMachine(s: CoreSim, name = "gpu1") {
  const r = s.run("user", { type: "machine.create", payload: { name, sshAlias: name, singleUserAck: true } } as CommandBodyInput);
  for (const e of s.pending("machine.probe")) s.succeed(e);
  return (r.result as { machineId: string }).machineId;
}

/** 测试里直接改机器记录（指纹已确认、身份已记下）。 */
function patchMachine(s: CoreSim, machineId: string, over: Partial<Machine>) {
  s.state.applyEvent({ type: "machine.updated", payload: { ...s.get("machines", machineId), ...over } });
}

function link(s: CoreSim, machineId: string, state: Machine["link"]["state"], extra: Record<string, unknown> = {}) {
  return s.run("runtime", { type: "machine.link", payload: { machineId, state, ...extra } } as CommandBodyInput);
}
const ready = (s: CoreSim, machineId: string, identity = ID_A) => link(s, machineId, "ready", { observedIdentity: identity });

function remoteRuntime(s: CoreSim, kind: "codex" | "claude", machineId: string, name: string): AgentRuntime {
  const base = builtinRuntime(kind === "codex" ? "rt:codex" : "rt:claude", s.now)!;
  const id = remoteRuntimeId(kind, machineId);
  const rt: AgentRuntime = {
    ...base,
    id,
    name,
    source: "machine",
    enabled: true,
    accountId: `acc:${id.slice(3)}`,
    machineId,
    remote: { executable: null, configDir: null, readUserSettings: kind === "claude" ? true : null },
    modelApi: null,
    launch: null,
    claude: null,
    status: { ...base.status, state: "ready", version: "fixture", capabilities: CODEX_CAPABILITIES },
  };
  s.state.applyEvent({ type: "runtime.updated", payload: rt });
  return rt;
}

/** 本机一个 Dot 和本机项目，外加连着的服务器 gpu1 上的一个项目（Dot 两个项目都能用）。 */
function world(opts: { maxAgents?: number } = {}) {
  const env = setup({ maxAgents: opts.maxAgents ?? 10 });
  const { s, dotId, projectId } = env;
  s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  const m = createMachine(s);
  // 沙箱探测过、能用（m7-spec 8.3）：没探测完的服务器上不派 Codex
  patchMachine(s, m, { hostKeys: [KEY_A], facts: { ...GIT_OK_FACTS, ...s.get("machines", m).facts, sandbox: { state: "ok" } } as unknown as MachineFacts });
  ready(s, m);
  remoteRuntime(s, "codex", m, "Codex@gpu1");
  const prj = s.run("user", { type: "project.create", payload: { name: "远端", rootPath: "/home/u/repo", isGitRepo: true, machineId: m } }).result as { projectId: string; workspaceId: string };
  s.run("user", { type: "dot.update", payload: { dotId, projectIds: [projectId, prj.projectId] } });
  return { ...env, m, remotePrj: prj.projectId, remoteWs: prj.workspaceId };
}

let procSeq = 0;
/** 进程管理器报来的进程（远端的 container 是 remote:<机器编号>:<boot id>:<容器>）。 */
function started(s: CoreSim, agentId: string, machineId: string | null, over: Record<string, unknown> = {}) {
  const a = s.get("agents", agentId);
  const processId = `prc_k4_${++procSeq}`;
  s.run("process", {
    type: "process.started",
    payload: {
      processId,
      ownerKind: "agent",
      ownerId: agentId,
      agentId,
      generation: a.generation,
      pid: 100 + procSeq,
      startedAtOs: s.now,
      commandLine: "codex app-server",
      container: machineId ? remoteProcessContainer(machineId, BOOT, `scope-${procSeq}`) : `pg:${procSeq}`,
      machineId,
      ...over,
    },
  } as CommandBodyInput);
  return processId;
}

/** 派一个服务器上的 Agent、跑起来（会话加载着、有进程记录）。 */
function liveRemote(s: CoreSim, dotId: string, ws: string, m: string, extra: Record<string, unknown> = {}) {
  const { agentId } = spawn(s, dotId, ws, extra);
  boot(s, agentId);
  const processId = started(s, agentId, m);
  return { agentId, processId };
}

/** 一个远端的平台 worktree（收尾时会排检查点提交）。 */
function remoteWorktree(s: CoreSim, dotId: string, projectId: string) {
  const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree", shortName: "wt" } }).result as { workspaceId: string };
  const eff = s.one("workspace.create_worktree", (e) => (e.body.payload as { workspaceId: string }).workspaceId === r.workspaceId);
  s.succeed(eff, { path: `/home/u/.opendots-remote/clients/x/worktrees/${r.workspaceId}`, branch: "opendots/wt", headCommit: "base1" });
  return r.workspaceId;
}

describe("受管任务的远端检查点", () => {
  it.each(["offline", "identity", "path", "keys"] as const)("建单后不把派发改到离线或已替换的目标 · %s", why => {
    const { s, dotId, m, remotePrj, remoteWs } = world();
    const { workOrderIds: [workOrderId] } = s.run("user", { type: "goal.create", payload: {
      title: "固定执行机", items: [{ dotId, title: "检查", description: "只读", criteria: ["有结果"],
        scope: { kind: "project", projectId: remotePrj, workspaceId: remoteWs } }],
    } }).result as { workOrderIds: [string] };
    expect(s.get("workOrders", workOrderId).managed?.remoteTarget).toHaveLength(64);
    if (why === "offline") link(s, m, "offline");
    if (why === "identity") patchMachine(s, m, { identity: ID_B });
    if (why === "keys") patchMachine(s, m, { hostKeys: [`SHA256:${"B".repeat(43)}`] });
    if (why === "path") s.state.applyEvent({ type: "workspace.updated", payload: { ...s.get("workspaces", remoteWs), path: "/home/u/other" } });
    if (why !== "offline") {
      const expectedRemoteTarget = s.get("workOrders", workOrderId).managed!.remoteTarget;
      expect(s.try("user", { type: "goal.create", payload: { title: "过期预览", items: [{
        dotId, title: "核对", description: "只读", criteria: ["依据"], expectedRemoteTarget,
        scope: { kind: "project", projectId: remotePrj, workspaceId: remoteWs },
      }] } }).ok).toBe(false);
    }
    const request = { type: "work_order.dispatch" as const, payload: {
      workOrderId, revision: 1, preset: "read_only" as const, runtimeId: remoteRuntimeId("codex", m),
    } };
    expect(s.try("user", request).ok).toBe(false);
    expect(s.state.find("agents", { workOrderId })).toHaveLength(0);
    if (why === "offline") {
      ready(s, m);
      expect(s.state.find("agents", { workOrderId })).toHaveLength(0);
      s.run("user", request);
      expect(s.state.find("agents", { workOrderId })[0]).toMatchObject({ machineId: m, workspaceId: remoteWs });
    }
  });

  function managedWriter(starting = false) {
    const { s, dotId, m, remotePrj, rootWs } = world();
    const workspaceId = remoteWorktree(s, dotId, remotePrj);
    const { workOrderIds: [workOrderId] } = s.run("user", { type: "goal.create", payload: {
      title: "远端验收", items: [{ dotId, title: "检查远端", description: "不得改到本机", criteria: ["有证据"],
        scope: { kind: "project", projectId: remotePrj, workspaceId } }],
    } }).result as { workOrderIds: [string] };
    const address = { workOrderId, revision: 1 };
    const dispatch = (runtimeId: string) => ({ type: "work_order.dispatch" as const,
      payload: { ...address, runtimeId, preset: "workspace_write" as const } });
    expect(s.try("user", dispatch("rt:codex")).ok).toBe(false);
    expect(s.state.find("agents", { workOrderId })).toHaveLength(0);
    s.run("user", dispatch(remoteRuntimeId("codex", m)));
    const agentId = s.get("workOrders", workOrderId).managed!.agentId!;
    const approval = s.get("agents", agentId).spawnApprovalRequestId;
    if (approval) s.run("user", { type: "request.respond", payload: { requestId: approval, by: "user", optionId: "approve" } });
    const { currentTurnId, startCommit } = starting ? s.get("agents", agentId) : boot(s, agentId);
    const processId = started(s, agentId, m);
    const clean = { commit: null, skipped: "no_changes" as const, head: startCommit, excludedLarge: [], excludedArtifacts: [] };
    return { s, dotId, m, remotePrj, rootWs, workspaceId, address, agentId, processId, turnId: currentTurnId!, clean };
  }

  function disconnect(ended: "completed" | "interrupted" | "draining") {
    const { s, dotId, m, remotePrj, rootWs, workspaceId, address, agentId, processId, turnId, clean } = managedWriter();
    if (ended === "draining") s.ingest(agentId, { type: "item.updated", turnId, item: {
      id: "itm:codex:running", nativeId: "running", type: "command", status: "in_progress", command: "make",
      text: null, cwd: null, exitCode: null, output: null, files: null, requestId: null,
    } });
    if (ended !== "interrupted") report(s, agentId);
    else {
      s.run("user", { type: "agent.interrupt", payload: { agentId } });
      s.succeed(s.one("agent.interrupt"));
    }
    endTurn(s, agentId, ended === "draining" ? "completed" : ended);
    const original = s.get("agents", agentId).finishing!;
    expect(original.step).toBe(ended === "draining" ? 1 : 2);
    if (ended === "draining") expect(s.pending("checkpoint.commit")).toHaveLength(0);
    link(s, m, "offline", { lostProcessIds: [processId] });
    const cp = s.one("checkpoint.commit");
    expect(cp.body.payload).toMatchObject({ agentId, workspaceId, turnId, marker: "turn" });
    if (ended !== "draining") expect(cp.effectId).toBe(original.checkpointEffectId);
    expect(s.get("agents", agentId)).toMatchObject({ status: "failed", machineId: m, workspaceId, finishing: null });
    expect(s.get("agentTurns", turnId)).toMatchObject({ finishLost: true, recoveryCheckpointEffectId: cp.effectId });
    expect(hostEffectWriteBlockers(s.state, cp)).toContain("process:" + processId);
    expect(managedSources(s.state, remotePrj).unresolved).toBe(true);
    const local = spawn(s, dotId, rootWs, { preset: "read_only" });
    expect(boot(s, local.agentId).machineId).toBeNull();
    const reconnect = () => {
      ready(s, m);
      s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [processId] } });
      expect(hostEffectWriteBlockers(s.state, cp)).toContain("process:" + processId);
      s.run("process", { type: "process.exited", payload: { processId, exitCode: null, terminateReason: "restart_cleanup" } });
    };
    return { s, m, cp, clean, reconnect, turnId, agentId, remotePrj, workspaceId, address, processId };
  }

  it.each(["completed", "interrupted", "draining"] as const)("清理后只认原检查点，不能把断线当成通过 · %s", ended => {
    const { s, reconnect, agentId, workspaceId, cp, clean, remotePrj, address, turnId } = disconnect(ended);
    reconnect();
    expect(hostEffectWriteBlockers(s.state, cp)).toEqual([]);
    expect(s.try("user", { type: "work_order.control", payload: { ...address, action: "revise",
      description: "改变目标", criteria: ["已完成"] } })).toMatchObject({ ok: false, code: "conflict" });
    expect(managedCheckpointProblem(s.state, agentId, workspaceId)).toBeNull();
    s.succeed(cp, clean);
    expect(s.get("agentTurns", turnId)).toMatchObject({ checkpointUnchangedHead: clean.head, finishLost: true });
    expect(s.get("agentTurns", turnId).recoveryCheckpointEffectId).toBeUndefined();
    expect(managedSources(s.state, remotePrj).unresolved).toBe(false);
    expect(s.try("user", { type: "work_order.review", payload: { ...address, criterionId: "r1-c1", status: "passed", evidence: "仅有汇报" } }))
      .toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.pending("checkpoint.commit")).toHaveLength(0);
    s.run("user", { type: "work_order.control", payload: { ...address, action: "revise", description: "重新核对", criteria: ["完成检查"] } });
    expect(managedSources(s.state, remotePrj).unresolved).toBe(false);
  });

  it("等待命令退出时断线，重复报断线不重复排队，进程尚未确认退出时不能解除保护", () => {
    const { s, m, cp, clean, processId, remotePrj, turnId } = disconnect("draining");
    link(s, m, "offline", { lostProcessIds: [processId] });
    expect(s.one("checkpoint.commit").effectId).toBe(cp.effectId);
    ready(s, m);
    s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [processId] } });
    s.succeed(cp, clean);
    expect(s.get("agentTurns", turnId).checkpointUnchangedHead).toBeUndefined();
    expect(managedSources(s.state, remotePrj).unresolved).toBe(true);
  });

  it.each(["pending", "running"] as const)("受管收尾断线撤销检查，确认新身份后也不再执行 · %s", state => {
    const { s, m, remotePrj, agentId, turnId, processId, clean } = managedWriter();
    const { requestId } = s.run("user", { type: "command_config.propose", payload: {
      projectId: remotePrj, kind: "check", name: "test", commandLine: "make test",
    } }).result as { requestId: string };
    s.run("user", { type: "request.respond", payload: { requestId, optionId: "approve", by: "user" } });
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", agentId), changeScope: ["src/**"] } });
    report(s, agentId);
    endTurn(s, agentId);
    s.succeed(s.one("checkpoint.commit"), clean);
    const scope = s.one("scope_check.execute");
    const check = s.one("check_run.execute");
    const checkRunId = s.get("agentTurns", turnId).checkRunId!;
    if (state === "running") {
      s.succeed(scope, { changed: [], outOfScope: [], declared: true });
      s.state.setEffectStatus(check.effectId, "running", s.now);
    }
    link(s, m, "offline", { lostProcessIds: [processId] });
    expect(s.get("agentTurns", turnId)).toMatchObject({ finishLost: true });
    expect(s.get("agents", agentId)).toMatchObject({ status: "failed", finishing: null });
    if (state === "pending") {
      expect(s.state.effectRows.get(scope.effectId)?.status).toBe("cancelled");
      expect(s.state.effectRows.get(check.effectId)?.status).toBe("cancelled");
      expect(s.get("checkRuns", checkRunId)).toMatchObject({ status: "cancelled", completedAt: s.now });
    } else {
      expect(s.state.effectRows.get(check.effectId)?.stopRequested).toBe(true);
    }
    expect(ready(s, m, ID_B).result).toMatchObject({ state: "identity_changed" });
    s.run("user", { type: "machine.confirm_identity", payload: { machineId: m, identity: ID_B } });
    ready(s, m, ID_B);
    s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [processId] } });
    s.run("process", { type: "process.exited", payload: { processId, exitCode: null, terminateReason: "machine_lost" } });
    expect(s.pending("check_run.execute")).toHaveLength(0);
    expect(s.pending("scope_check.execute")).toHaveLength(0);
    expect(s.pending("checkpoint.commit")).toHaveLength(0);
  });

  it.each(["starting", "stopping"])("先停止或启动尚未回执时断线，补拍只认原进程代次 · %s", stage => {
    const { s, m, agentId, turnId, processId, remotePrj, clean, address } = managedWriter(stage === "starting");
    const generation = s.get("agents", agentId).generation;
    if (stage === "stopping") {
      report(s, agentId);
      endTurn(s, agentId);
      s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } } as CommandBodyInput);
    }
    const original = stage === "stopping" ? s.one("checkpoint.commit") : null;
    link(s, m, "offline", { lostProcessIds: [processId] });
    expect(s.get("agentTurns", turnId).recoveryGeneration).toBe(generation);
    if (stage === "starting") expect(s.get("agents", agentId).generation).toBe(generation + 1);
    ready(s, m);
    s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [processId] } });
    s.run("process", { type: "process.exited", payload: { processId, exitCode: null, terminateReason: "restart_cleanup" } });
    const cp = s.one("checkpoint.commit");
    if (original) expect(cp.effectId).toBe(original.effectId);
    const head = "d".repeat(40);
    s.succeed(cp, { ...clean, head, commit: head, skipped: null });
    expect(s.get("agentTurns", turnId).checkpointCommit).toBe(head);
    expect(managedSources(s.state, remotePrj).unresolved).toBe(false);
    if (stage === "stopping") {
      expect(s.get("agents", agentId).status).toBe("stopped");
      expect(s.get("agentTurns", turnId).finishLost).toBe(true);
    }
    expect(s.try("user", { type: "work_order.review", payload: { ...address, criterionId: "r1-c1", status: "passed", evidence: "仅有汇报" } }).ok).toBe(false);
  });

  it("停止期间轮次提交先返回，清理后用停止检查点核对，不提前放行", () => {
    const { s, m, agentId, turnId, processId, remotePrj, clean } = managedWriter();
    report(s, agentId);
    endTurn(s, agentId);
    const original = s.one("checkpoint.commit");
    s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } } as CommandBodyInput);
    const head = "e".repeat(40);
    s.succeed(original, { ...clean, head, commit: head, skipped: null });
    expect(s.get("agentTurns", turnId)).toMatchObject({ checkpointCommit: null, pendingTurnCommit: head });
    expect(managedSources(s.state, remotePrj).unresolved).toBe(true);
    link(s, m, "offline", { lostProcessIds: [processId] });
    ready(s, m);
    s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [processId] } });
    s.run("process", { type: "process.exited", payload: { processId, exitCode: null, terminateReason: "restart_cleanup" } });
    const stop = s.one("checkpoint.commit");
    expect(stop.body.payload).toMatchObject({ marker: "stop" });
    s.succeed(stop, { ...clean, head, skipped: "already_committed" });
    expect(s.get("agents", agentId).status).toBe("stopped");
    expect(s.get("agentTurns", turnId)).toMatchObject({ checkpointCommit: head, finishLost: true });
    expect(s.get("agentTurns", turnId).pendingTurnCommit).toBeUndefined();
    expect(managedSources(s.state, remotePrj).unresolved).toBe(false);
  });

  it.each([true, false])("收尾断线后手动停止，复用原检查点并结束停止状态 · 再次断线 %s", lostAgain => {
    const { s, m, cp, clean, reconnect, turnId, agentId, remotePrj } = disconnect("completed");
    s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } } as CommandBodyInput);
    reconnect();
    expect(s.one("checkpoint.commit").effectId).toBe(cp.effectId);
    expect(s.get("agents", agentId).stopping?.checkpointEffectId).toBe(cp.effectId);
    if (lostAgain) link(s, m, "offline");
    const head = "d".repeat(40);
    s.succeed(cp, { ...clean, head, commit: head, skipped: null });
    expect(s.get("agents", agentId).status).toBe("stopped");
    expect(s.get("agentTurns", turnId).checkpointCommit).toBe(lostAgain ? null : head);
    expect(managedSources(s.state, remotePrj).unresolved).toBe(lostAgain);
  });

  it.each(["offline", "identity", "abandon"].flatMap(why =>
    ["no_changes", "commit", "already_committed"].map(kind => ({ why, kind })))
  )("未核实进程或执行机时不采信迟到的检查点 · $why · $kind", ({ why, kind }) => {
    const { s, m, cp, clean, reconnect, turnId, agentId, remotePrj, workspaceId, processId } = disconnect("interrupted");
    if (why === "identity") {
      reconnect();
      patchMachine(s, m, { identity: ID_B });
    }
    if (why === "abandon") {
      s.run("user", { type: "machine.abandon_processes", payload: { machineId: m, processIds: [processId] } });
      ready(s, m);
    }
    if (why !== "offline") expect(managedCheckpointProblem(s.state, agentId, workspaceId)).toBeTruthy();
    const head = "b".repeat(40);
    s.succeed(cp, kind === "no_changes" ? clean : { ...clean, head, commit: kind === "commit" ? head : null,
      skipped: kind === "commit" ? null : "already_committed" });
    expect(s.get("agentTurns", turnId).checkpointCommit).toBeNull();
    expect(s.get("agentTurns", turnId).checkpointError).toBeTruthy();
    expect(s.get("agentTurns", turnId).checkpointUnchangedHead).toBeUndefined();
    expect(managedSources(s.state, remotePrj).unresolved).toBe(true);
  });
});

describe("断线（machine.link offline，m7-spec 4.6）", () => {
  it("在跑的记失败、收尾中的不等收尾、停止中的等确认、空闲的只改 sessionLoaded；进程记录不改；有通知", () => {
    const { s, dotId, m, remoteWs, remotePrj } = world();
    const running = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    // 收尾中：远端 worktree 上的 Agent 交了汇报，等检查点提交。
    const wt = remoteWorktree(s, dotId, remotePrj);
    const finishing = liveRemote(s, dotId, wt, m);
    report(s, finishing.agentId);
    endTurn(s, finishing.agentId);
    expect(s.get("agents", finishing.agentId).status).toBe("finishing");
    const checkpoint = s.one("checkpoint.commit", (e) => (e.body.payload as { agentId: string }).agentId === finishing.agentId);
    // 空闲：一轮结束，会话还加载着。
    const idle = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    report(s, idle.agentId);
    endTurn(s, idle.agentId);
    expect(s.get("agents", idle.agentId)).toMatchObject({ sessionLoaded: true });
    expect(["idle", "completed"]).toContain(s.get("agents", idle.agentId).status);
    // 停止中。
    const stopping = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    s.run("user", { type: "agent.stop", payload: { agentId: stopping.agentId, by: "user" } } as CommandBodyInput);
    expect(s.get("agents", stopping.agentId).status).toBe("stopping");

    const lost = [running.processId, finishing.processId, idle.processId, stopping.processId, "prc_not_here"];
    const r = link(s, m, "offline", { reason: "ssh 退出了（255）", lostProcessIds: lost });
    expect(r.result).toMatchObject({ state: "offline", stopped: 2, ignored: ["prc_not_here"] });

    const ra = s.get("agents", running.agentId);
    expect(ra).toMatchObject({ status: "failed", sessionLoaded: false });
    expect(ra.failReason).toContain("和服务器 gpu1 的连接断了，Agent 已停下");
    const fa = s.get("agents", finishing.agentId);
    expect(fa).toMatchObject({ status: "failed", sessionLoaded: false, finishing: null });
    expect(fa.failReason).toContain("收尾没做完");
    // 已经排着的检查点照旧排着（推迟到确认之后补拍，4.6 第 5 条）。
    expect(s.pending("checkpoint.commit").map((e) => e.effectId)).toContain(checkpoint.effectId);
    expect(s.get("agents", idle.agentId)).toMatchObject({ sessionLoaded: false });
    expect(["idle", "completed"]).toContain(s.get("agents", idle.agentId).status);
    expect(s.get("agents", stopping.agentId)).toMatchObject({ status: "stopping", sessionLoaded: false });
    // 进程记录不改（4.6 第 3 条）。
    for (const id of lost.slice(0, 4)) expect(s.get("processes", id).status).toBe("running");

    const errs = deliveries(s, dotId, "agent_error").map((x) => x.text);
    expect(errs.some((t) => t.includes("和服务器 gpu1 的连接断了，Agent 已停下"))).toBe(true);
    expect(errs.some((t) => t.includes("收尾没做完") && t.includes("这一轮交过汇报"))).toBe(true);
    expect(deliveries(s, dotId, "platform_notice").some((x) => x.text.includes("会话随连接断了，下次给它发消息时重开"))).toBe(true);
    const note = s.state.find("notifications", { kind: "machine_link" });
    expect(note).toHaveLength(1);
    expect(note[0]!.body).toContain("上面的 2 个 Agent 已停下");
    expect(s.get("machines", m).link).toMatchObject({ state: "offline", reason: "ssh 退出了（255）" });
  });

  it("断线后：给失败的 Agent 发消息排队 machine_unavailable；同一工作区的新写入者也挡着（写锁不放）", () => {
    const { s, dotId, m, remoteWs } = world();
    const a = liveRemote(s, dotId, remoteWs, m);
    link(s, m, "offline", { reason: "心跳超时", lostProcessIds: [a.processId] });
    s.run("dot", { type: "agent.message.send", payload: { agentId: a.agentId, text: "接着做", from: "dot" } } as CommandBodyInput);
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    const b = spawn(s, dotId, remoteWs);
    expect(s.get("agents", b.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    // 连上了，但旧进程还没确认清掉：新写入者挡在写锁上，旧 Agent 自己还是等机器（进程记录 running、会话没加载）。
    ready(s, m);
    expect(s.get("agents", b.agentId)).toMatchObject({ status: "queued", queuedReason: "write_lock" });
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
  });

  it("连接中、身份变了时不派活；连上的不能带丢掉的进程；不是平台不能报", () => {
    const { s, dotId, m, remoteWs } = world();
    link(s, m, "connecting");
    const b = spawn(s, dotId, remoteWs);
    expect(s.get("agents", b.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    expect(s.try("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: ID_A, lostProcessIds: ["prc_x"] } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("runtime", { type: "machine.link", payload: { machineId: m, state: "ready" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", { type: "machine.link", payload: { machineId: m, state: "offline" } })).toMatchObject({ ok: false, code: "forbidden" });
    ready(s, m);
    expect(s.pending("agent.start").some((e) => (e.body.payload as { agentId: string }).agentId === b.agentId)).toBe(true);
    // 删了的机器报来的跳过。
    expect(s.try("runtime", { type: "machine.link", payload: { machineId: "mch_gone", state: "offline" } })).toMatchObject({ ok: true });
  });
});

describe("重连清理（machine.cleaned，m7-spec 4.4）", () => {
  it("只认这台机器上 running 的编号；gone 之后的 process.exited(machine_lost) 只改 sessionLoaded；没确认的记进 pendingCleanup", () => {
    const { s, dotId, m, remoteWs } = world();
    const a = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    const b = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    const c = liveRemote(s, dotId, remoteWs, m);
    // 本机的一个进程：助手报了也不认。
    const { agentId: localAgent } = spawn(s, dotId, s.state.find("workspaces", { machineId: null })[0]!.id, { preset: "read_only" });
    boot(s, localAgent);
    const localProc = started(s, localAgent, null);
    link(s, m, "offline", { reason: "断了", lostProcessIds: [a.processId, b.processId, c.processId] });
    const errorsBefore = deliveries(s, dotId, "agent_error").length;
    ready(s, m);
    const r = s.run("runtime", {
      type: "machine.cleaned",
      payload: { machineId: m, gone: [a.processId, localProc, "prc_unknown"], stuck: [b.processId], unknown: [], unmentioned: [c.processId] },
    });
    expect(r.result).toMatchObject({ gone: [a.processId], stuck: [b.processId], unmentioned: [c.processId], ignored: [localProc, "prc_unknown"] });
    expect(s.get("machines", m).pendingCleanup).toEqual({ stuck: [b.processId], unknown: [], unmentioned: [c.processId] });
    expect(s.get("processes", localProc).status).toBe("running");
    const notices = deliveries(s, dotId, "platform_notice").map((x) => x.text);
    expect(notices.some((t) => t.includes("已重新连上服务器 gpu1，确认 Agent") && t.includes("写锁已放开"))).toBe(true);
    expect(notices.some((t) => t.includes("没能确认清掉"))).toBe(true);
    expect(s.state.find("notifications", { kind: "machine_cleaned" })).toHaveLength(1);

    s.run("process", { type: "process.exited", payload: { processId: a.processId, exitCode: null, terminateReason: "machine_lost" } });
    expect(s.get("processes", a.processId)).toMatchObject({ status: "exited", terminateReason: "machine_lost" });
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
    // 不再走一遍意外退出（4.6 第 8 条）。
    expect(deliveries(s, dotId, "agent_error")).toHaveLength(errorsBefore);
    // 后来真退出的，从 pendingCleanup 里拿掉。
    s.run("process", { type: "process.exited", payload: { processId: b.processId, exitCode: null, terminateReason: "machine_lost" } });
    expect(s.get("machines", m).pendingCleanup).toEqual({ stuck: [], unknown: [], unmentioned: [c.processId] });
  });

  it("同一个编号既报清掉了又报杀不掉：当没清掉", () => {
    const { s, dotId, m, remoteWs } = world();
    const a = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    link(s, m, "offline", { lostProcessIds: [a.processId] });
    ready(s, m);
    const r = s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [a.processId], stuck: [a.processId] } });
    expect(r.result).toMatchObject({ gone: [], stuck: [a.processId], ignored: [] });
    expect(deliveries(s, dotId, "platform_notice").some((x) => x.text.includes("写锁已放开"))).toBe(false);
  });

  it("停止中的 Agent 在确认清掉后走到 stopped", () => {
    const { s, dotId, m, remoteWs } = world();
    const a = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    s.run("user", { type: "agent.stop", payload: { agentId: a.agentId, by: "user" } } as CommandBodyInput);
    link(s, m, "offline", { lostProcessIds: [a.processId] });
    expect(s.get("agents", a.agentId).status).toBe("stopping");
    ready(s, m);
    s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [a.processId] } });
    expect(s.get("agents", a.agentId).status).toBe("stopping");
    s.run("process", { type: "process.exited", payload: { processId: a.processId, exitCode: null, terminateReason: "restart_cleanup" } });
    expect(s.get("agents", a.agentId).status).toBe("stopped");
  });

  it("这次连接之后才起的进程不当上一次留下的", () => {
    const { s, dotId, m, remoteWs } = world();
    s.advance(1000);
    ready(s, m);
    s.advance(1000);
    const a = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    const r = s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, unmentioned: [a.processId] } });
    expect(r.result).toMatchObject({ unmentioned: [], ignored: [a.processId] });
    expect(s.get("machines", m).pendingCleanup).toBeNull();
  });

  it("ready → ready（core 没看到中间的 offline）：since 从新的这次算，上一次连接起的进程照样清（P1 复核第 1 条）", () => {
    const { s, dotId, m, remoteWs } = world();
    s.advance(1000);
    // 上一次连接上起的进程（process.started 晚到，断线时库里还没有；offline 被去抖压着、被重连换掉）
    const a = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    const before = s.get("machines", m).link.since;
    s.advance(1000);
    ready(s, m);
    expect(s.get("machines", m).link.since > before).toBe(true);
    const r = s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [a.processId] } });
    expect(r.result).toMatchObject({ gone: [a.processId], ignored: [] });
    // 别的状态没变时 since 照旧保留
    s.advance(1000);
    link(s, m, "offline", { reason: "断了" });
    const off = s.get("machines", m).link.since;
    s.advance(1000);
    link(s, m, "offline", { reason: "还是断着" });
    expect(s.get("machines", m).link.since).toBe(off);
  });
});

describe("放弃进程（machine.abandon_processes，m7-spec 4.5）", () => {
  it("连不上时：这台机器上所有 running 的；只放弃你看到的那几个；记成 machine_lost，写锁放开", () => {
    const { s, dotId, m, remoteWs } = world();
    const a = liveRemote(s, dotId, remoteWs, m);
    const b = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    link(s, m, "offline", { lostProcessIds: [a.processId, b.processId] });
    expect(s.try("dot", { type: "machine.abandon_processes", payload: { machineId: m, processIds: [a.processId] } })).toMatchObject({ ok: false, code: "forbidden" });
    const r = s.run("user", { type: "machine.abandon_processes", payload: { machineId: m, processIds: [a.processId, "prc_other"] } });
    expect(r.result).toMatchObject({ abandoned: [a.processId], ignored: ["prc_other"] });
    expect(s.get("processes", a.processId)).toMatchObject({ status: "exited", terminateReason: "machine_lost", abandoned: true });
    expect(s.get("processes", b.processId).status).toBe("running");
    expect(deliveries(s, dotId, "platform_notice").some((x) => x.text.includes("用户放弃了服务器 gpu1 上 Agent"))).toBe(true);
    // 再放弃一次：已经不在范围里。
    expect(s.try("user", { type: "machine.abandon_processes", payload: { machineId: m, processIds: [a.processId] } })).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("连着时：只限 pendingCleanup 里的，当前连接起的不碰", () => {
    const { s, dotId, m, remoteWs } = world();
    const old = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    link(s, m, "offline", { lostProcessIds: [old.processId] });
    s.advance(1000);
    ready(s, m);
    s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, stuck: [old.processId] } });
    s.advance(1000);
    const fresh = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    expect(s.try("user", { type: "machine.abandon_processes", payload: { machineId: m, processIds: [fresh.processId] } })).toMatchObject({ ok: false, code: "invalid_state" });
    const r = s.run("user", { type: "machine.abandon_processes", payload: { machineId: m, processIds: [old.processId, fresh.processId] } });
    expect(r.result).toMatchObject({ abandoned: [old.processId], ignored: [fresh.processId] });
    expect(s.get("processes", fresh.processId).status).toBe("running");
    expect(s.get("agents", fresh.agentId)).toMatchObject({ status: "running", sessionLoaded: true });
    expect(s.get("machines", m).pendingCleanup).toBeNull();
  });
});

describe("身份变了（m7-spec 3.5）", () => {
  it("连上时报的身份和记下的不一样：记 identity_changed，不认清理结果、不派活；你确认后重新连", () => {
    const { s, dotId, m, remoteWs } = world();
    expect(s.get("machines", m).identity).toEqual(ID_A);
    const a = liveRemote(s, dotId, remoteWs, m, { preset: "read_only" });
    link(s, m, "offline", { lostProcessIds: [a.processId] });
    const r = ready(s, m, ID_B);
    expect(r.result).toMatchObject({ state: "identity_changed" });
    expect(s.get("machines", m)).toMatchObject({ identity: ID_A, pendingIdentity: ID_B, link: { state: "identity_changed" } });
    const c = s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [a.processId] } });
    expect(c.events.map((e) => e.type)).toEqual(["timer.skipped"]);
    expect(s.get("machines", m).pendingCleanup).toBeNull();
    const b = spawn(s, dotId, remoteWs);
    expect(s.get("agents", b.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    // 等确认期间又报 ready（同一个新身份）：照样不认。
    expect(ready(s, m, ID_B).result).toMatchObject({ state: "identity_changed" });
    s.run("user", { type: "machine.confirm_identity", payload: { machineId: m, identity: ID_B } });
    expect(s.get("machines", m)).toMatchObject({ identity: ID_B, pendingIdentity: null });
    expect(s.one("machine.connect").body.payload).toEqual({ machineId: m, action: "reconnect" });
    ready(s, m, ID_B);
    expect(s.get("machines", m).link.state).toBe("ready");
  });

  it("连接管理直接报 identity_changed 时要带新身份；第一次连上时直接记下身份", () => {
    const s = new CoreSim();
    const m = createMachine(s);
    expect(s.try("runtime", { type: "machine.link", payload: { machineId: m, state: "identity_changed" } })).toMatchObject({ ok: false, code: "bad_request" });
    ready(s, m, ID_B);
    expect(s.get("machines", m)).toMatchObject({ identity: ID_B, pendingIdentity: null, link: { state: "ready" } });
    expect(s.get("machines", m).lastReadyAt).toBe(s.now);
    link(s, m, "identity_changed", { observedIdentity: ID_A });
    expect(s.get("machines", m)).toMatchObject({ identity: ID_B, pendingIdentity: ID_A });
    link(s, m, "host_key_changed", { observedHostKeys: [`SHA256:${"Z".repeat(43)}`] });
    expect(s.get("machines", m).pendingHostKeys).toEqual([`SHA256:${"Z".repeat(43)}`]);
  });
});

describe("进程记录占写锁（m7-spec 4.6 第 4 条，D-345），本机也一样", () => {
  it("本机 Agent 的会话没加载、进程记录还 running：同一工作区的新写入者挡在 write_lock；进程确认退出后放开", () => {
    const { s, dotId, rootWs } = setup();
    const a = spawn(s, dotId, rootWs);
    boot(s, a.agentId);
    const proc = started(s, a.agentId, null);
    endTurn(s, a.agentId);
    // 重启对账以后：会话没加载，进程没确认清掉。
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", a.agentId), sessionLoaded: false, status: "interrupted" } });
    const b = spawn(s, dotId, rootWs);
    expect(s.get("agents", b.agentId)).toMatchObject({ status: "queued", queuedReason: "write_lock" });
    // 只读的不受限。
    const ro = spawn(s, dotId, rootWs, { preset: "read_only" });
    expect(s.get("agents", ro.agentId).status).not.toBe("queued");
    s.run("process", { type: "process.exited", payload: { processId: proc, exitCode: 0, terminateReason: "restart_cleanup" } });
    expect(s.get("agents", b.agentId).status).not.toBe("queued");
  });

  it("会话还加载着的空闲 Agent 的进程不挡（照它的状态算）", () => {
    const { s, dotId, rootWs } = setup();
    const a = spawn(s, dotId, rootWs);
    boot(s, a.agentId);
    started(s, a.agentId, null);
    report(s, a.agentId);
    endTurn(s, a.agentId);
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "completed", sessionLoaded: true });
    const b = spawn(s, dotId, rootWs);
    expect(s.get("agents", b.agentId).status).not.toBe("queued");
  });

  it("process.started：远端的 container 要对得上这台机器，本机的不能是 remote:；和 Agent 不在一台机器上拒绝", () => {
    const { s, dotId, m, remoteWs, rootWs } = world();
    const { agentId } = spawn(s, dotId, remoteWs, { preset: "read_only" });
    boot(s, agentId);
    expect(() => started(s, agentId, m, { container: remoteProcessContainer("mch_other", BOOT, "x") })).toThrow(/container/);
    expect(() => started(s, agentId, null, { container: remoteProcessContainer(m, BOOT, "x") })).toThrow();
    const local = spawn(s, dotId, rootWs, { preset: "read_only" });
    boot(s, local.agentId);
    expect(() => started(s, local.agentId, m)).toThrow(/同一台机器/);
  });
});

describe("主机写入租约按机器（m7-spec 4.11）", () => {
  it("effectMachineId：工作区 → 项目，只有 Agent → Agent，条目 → 条目的机器，Windows 沙箱 → 本机，合并 → 项目；推不出来抛错", () => {
    const { s, dotId, m, remoteWs, remotePrj, rootWs, projectId } = world();
    const { agentId } = spawn(s, dotId, remoteWs, { preset: "read_only" });
    const at = (body: unknown) => effectMachineId(s.state, body as EffectBody);
    expect(at({ type: "workspace.init", payload: { workspaceId: remoteWs, checkRunId: "c" } })).toBe(m);
    expect(at({ type: "workspace.init", payload: { workspaceId: rootWs, checkRunId: "c" } })).toBeNull();
    expect(at({ type: "agent.environment.prepare", payload: { agentId, environmentGeneration: 1 } })).toBe(m);
    expect(at({ type: "runtime.install", payload: { runtimeId: remoteRuntimeId("codex", m), confirmNoChecksum: false } })).toBe(m);
    expect(at({ type: "runtime.install", payload: { runtimeId: "rt:codex", confirmNoChecksum: false } })).toBeNull();
    expect(at({ type: "codex.windows_sandbox_setup", payload: {} })).toBeNull();
    expect(at({ type: "machine.install_sdk", payload: { machineId: m } })).toBe(m);
    expect(at({ type: "merge.apply", payload: { mergeId: "mrg_1", projectId: remotePrj, targetBranch: "main" } })).toBe(m);
    expect(at({ type: "conflict_check.execute", payload: { projectId } })).toBeNull();
    expect(() => at({ type: "workspace.remove", payload: { workspaceId: "wsp_gone" } })).toThrow(EffectMachineUnknown);
  });

  it("本机的完全访问 Agent 只挡本机：服务器上的写入动作、完全访问 Agent 照常；两台服务器之间也互不挡", () => {
    const { s, dotId, m, remoteWs, rootWs } = world();
    const m2 = createMachine(s, "gpu2");
    const base = spawn(s, dotId, rootWs, { preset: "read_only" });
    const local = { agentId: "agt_local_full" };
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", base.agentId), id: local.agentId, preset: "full_access", status: "running", sessionLoaded: true } });
    const effect = (workspaceId: string) => ({ effectId: `eff_${workspaceId}`, body: { type: "workspace.init", payload: { workspaceId, checkRunId: "c" } } as EffectBody, createdAt: s.now });
    expect(hostEffectWriteBlockers(s.state, effect(rootWs))).toContain(`agent:${local.agentId}`);
    expect(hostEffectWriteBlockers(s.state, effect(remoteWs))).toEqual([]);
    // 服务器上的完全访问 Agent：不被本机的挡；它占着的租约挡这台机器的写入，不挡本机、不挡 gpu2。
    const remote = { ...s.get("agents", local.agentId), id: "agt_remote_full", machineId: m, workspaceId: remoteWs, status: "running" as const };
    s.state.applyEvent({ type: "agent.updated", payload: remote });
    expect(hostWriteBlockers(s.state, { ...remote, status: "queued", queuedAt: s.now })).not.toContain(`agent:${local.agentId}`);
    expect(hostEffectWriteBlockers(s.state, effect(remoteWs))).toContain("agent:agt_remote_full");
    patchMachine(s, m2, {});
    const m2Body = { effectId: "eff_m2", body: { type: "runtime.install", payload: { runtimeId: remoteRuntime(s, "codex", m2, "Codex@gpu2").id, confirmNoChecksum: false } } as EffectBody, createdAt: s.now };
    expect(hostEffectWriteBlockers(s.state, m2Body)).toEqual([]);
  });

  it("没有沙箱的服务器：工作区任务的完全访问 Agent 拿共享租约，彼此不挡；电脑任务照旧独占", () => {
    const { s, dotId, m, remoteWs, rootWs } = world();
    const base = spawn(s, dotId, rootWs, { preset: "read_only" });
    const tmpl = s.get("agents", base.agentId);
    const full = { ...tmpl, id: "agt_full_a", preset: "full_access" as const, driver: "codex" as const, machineId: m, workspaceId: remoteWs, status: "running" as const, sessionLoaded: true };
    s.state.applyEvent({ type: "agent.updated", payload: full });
    const other = { ...full, id: "agt_full_b", status: "queued" as const, sessionLoaded: false, queuedAt: s.now };
    s.state.applyEvent({ type: "agent.updated", payload: other });
    expect(hostWriteBlockers(s.state, other)).toContain("agent:agt_full_a");
    const facts = { sandbox: { state: "unavailable", reason: "bwrap 不能建用户命名空间" } } as unknown as MachineFacts;
    patchMachine(s, m, { facts });
    expect(hostWriteBlockers(s.state, other)).toEqual([]);
    const host = { ...other, id: "agt_full_host", executionKind: "host" as const, workspaceId: null };
    expect(hostWriteBlockers(s.state, host)).toContain("agent:agt_full_a");
  });
});

describe("电脑任务的并发按机器（m7-spec 11.2）", () => {
  it("本机的电脑任务不占服务器的名额；服务器上照机器设置里的上限", () => {
    const { s, m } = world();
    const host = (machineId: string | null) => {
      const r = s.run("user", { type: "agent.create", payload: { target: { kind: "host", ...(machineId ? { machineId } : {}) }, title: "查盘", brief: "查盘", preset: "read_only", runtimeId: machineId ? remoteRuntimeId("codex", machineId) : undefined } } as CommandBodyInput);
      return (r.result as { agentId: string }).agentId;
    };
    const a = s.get("agents", host(null));
    s.state.applyEvent({ type: "agent.updated", payload: { ...a, status: "running", hostEnvironment: { ...(a.hostEnvironment as object), state: "ready" } as never } });
    // 服务器上的电脑任务（O1 块才接上 agent.create 的 machineId）：直接写一个排队的。
    const remote = { ...a, id: "agt_remote_host", machineId: m, runtimeId: remoteRuntimeId("codex", m), status: "queued" as const, pendingIntent: "start" as const, briefSent: false, queuedAt: s.now, hostEnvironment: { ...(a.hostEnvironment as object), state: "ready" } as never };
    s.state.applyEvent({ type: "agent.updated", payload: remote });
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentHostAgents: 1 } } });
    expect(s.get("agents", "agt_remote_host").queuedReason).not.toBe("host_concurrency");
    const second = { ...remote, id: "agt_remote_host2", queuedAt: s.now };
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", "agt_remote_host"), status: "running" } });
    s.state.applyEvent({ type: "agent.updated", payload: second });
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentHostAgents: 2 } } });
    expect(s.get("agents", "agt_remote_host2").queuedReason).toBe("host_concurrency");
    s.run("user", { type: "machine.update", payload: { machineId: m, settings: { maxConcurrentHostAgents: 2 } } });
    expect(s.get("agents", "agt_remote_host2").queuedReason).not.toBe("host_concurrency");
  });
});

describe("N1 复核：进程生命周期和写锁", () => {
  const startOf = (s: CoreSim, agentId: string) => [...s.state.effectRows.values()].filter((e) => e.body.type === "agent.start" && (e.body.payload as { agentId: string }).agentId === agentId);

  it("LIFE-1：开会话时断线，agent.start 取消、代次加一；迟到的进程当场结束，迟到的结果按过期代次丢掉", () => {
    const { s, dotId, m, remoteWs } = world();
    const { agentId } = spawn(s, dotId, remoteWs, { preset: "read_only" });
    const a0 = s.get("agents", agentId);
    expect(a0.status).toBe("starting");
    const eff = s.one("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === agentId);
    // 执行器正在跑这个动作：适配器已经起了进程
    s.state.setEffectStatus(eff.effectId, "running", s.now);
    const proc = started(s, agentId, m);
    link(s, m, "offline", { reason: "断了", lostProcessIds: [proc] });
    const a1 = s.get("agents", agentId);
    expect(a1).toMatchObject({ status: "failed", sessionLoaded: false, generation: a0.generation + 1 });
    expect(s.state.effectRows.get(eff.effectId)).toMatchObject({ stopRequested: true });
    // 重连以后执行器按原代次又起了一个进程：代次对不上，当场结束
    ready(s, m);
    const late = started(s, agentId, m, { generation: a0.generation });
    expect(s.pending("process.terminate").some((e) => (e.body.payload as { processId: string | null }).processId === late)).toBe(true);
    // 迟到的成功结果：过期代次，不当会话开着
    s.succeed(eff, { nativeThreadId: "thr-late", processId: late, headCommit: "c0ffee" });
    expect(s.get("agents", agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
  });

  it("LIFE-1：本机开会话时进程意外退出，同样取消 agent.start、加代次", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs, { preset: "read_only" });
    const g = s.get("agents", agentId).generation;
    const eff = s.one("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === agentId);
    s.state.setEffectStatus(eff.effectId, "running", s.now);
    const proc = started(s, agentId, null);
    s.run("process", { type: "process.exited", payload: { processId: proc, exitCode: 1 } } as CommandBodyInput);
    expect(s.get("agents", agentId)).toMatchObject({ status: "failed", generation: g + 1 });
    expect(s.state.effectRows.get(eff.effectId)).toMatchObject({ stopRequested: true });
  });

  it("LIFE-2：还没有进程记录的 starting 断线时照样停下：不占名额和写锁，重连后不接着开会话", () => {
    const { s, dotId, m, remoteWs } = world({ maxAgents: 1 });
    const { agentId } = spawn(s, dotId, remoteWs);
    expect(s.get("agents", agentId).status).toBe("starting");
    link(s, m, "offline", { reason: "断了", lostProcessIds: [] });
    expect(s.get("agents", agentId)).toMatchObject({ status: "failed" });
    expect(startOf(s, agentId).every((e) => e.status === "cancelled")).toBe(true);
    expect(deliveries(s, dotId, "agent_error").some((x) => x.text.includes("和服务器 gpu1 的连接断了"))).toBe(true);
    // 名额、写锁都放了：重连后同一工作区的新写入者直接开始
    ready(s, m);
    expect(startOf(s, agentId).some((e) => e.status === "pending")).toBe(false);
    const b = spawn(s, dotId, remoteWs);
    expect(s.get("agents", b.agentId).status).toBe("starting");
  });

  it("LIFE-4：重启后接着收尾、进程和会话都不在的 finishing，启动时补报的 offline（不带 lostProcessIds）也停下", () => {
    const { s, dotId, m, remotePrj } = world();
    const wt = remoteWorktree(s, dotId, remotePrj);
    const a = liveRemote(s, dotId, wt, m);
    report(s, a.agentId);
    endTurn(s, a.agentId);
    expect(s.get("agents", a.agentId).status).toBe("finishing");
    // 重启对账：进程确认清掉了，会话不再加载，接着收尾
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false, cleanedProcessIds: [a.processId] } } as CommandBodyInput);
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "finishing", sessionLoaded: false });
    const r = link(s, m, "offline", { reason: "OpenDots 重启了，重新连接", lostProcessIds: [] });
    expect(r.result).toMatchObject({ stopped: 1 });
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "failed", finishing: null });
  });

  it("LIFE-5：断线停下的 Agent 的检查点还没补拍，同一工作区的新写入者等它做完", () => {
    const { s, dotId, m, remotePrj } = world();
    const wt = remoteWorktree(s, dotId, remotePrj);
    const a = liveRemote(s, dotId, wt, m);
    link(s, m, "offline", { reason: "断了", lostProcessIds: [a.processId] });
    expect(s.get("agents", a.agentId).status).toBe("failed");
    const cp = s.one("checkpoint.commit", (e) => (e.body.payload as { agentId: string }).agentId === a.agentId);
    const b = spawn(s, dotId, wt);
    ready(s, m);
    s.run("runtime", { type: "machine.cleaned", payload: { machineId: m, gone: [a.processId] } });
    s.run("process", { type: "process.exited", payload: { processId: a.processId, exitCode: null, terminateReason: "machine_lost" } });
    // 进程记录结束了，但检查点还排着：仍然挡在写锁上
    expect(s.get("agents", b.agentId)).toMatchObject({ status: "queued", queuedReason: "write_lock" });
    s.succeed(cp, { commit: "c1", skipped: null, head: "c1", excludedLarge: [], excludedArtifacts: [] });
    expect(s.get("agents", b.agentId).status).toBe("starting");
  });
});

