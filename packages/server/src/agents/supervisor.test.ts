// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type {
  AgentDriver,
  AgentEvent,
  AgentSession,
  Command,
  CommandOutcome,
  EffectBody,
  ManagedChild,
  OpenSessionInput,
  OutputDelta,
  ProcessManager,
  SpawnSpec,
} from "@opendots/contracts";
import { CoreSim } from "@opendots/core/testing";
import { CODEX_CAPABILITIES, effectQueueKey, WorkflowOperation, TurnPreflightError } from "@opendots/contracts";
import { AgentSupervisor, SpawnRecorder } from "./supervisor.ts";
import { MemoryOutputFeed, resolvePaths } from "../runtime/basics.ts";
import { agentTmpDir } from "../runtime/tmp.ts";
import { prepareHostEnvironment } from "./host-environment.ts";
import type { ReadStore } from "../types.ts";
import { fx } from "../store/fixtures.ts";
import { sampleFacts } from "../remote/test-fixtures.ts";
import { workflowInputPaths } from "../workflows/artifact-files.ts";
import { workflowPlanHash } from "@opendots/core";
import { runtimeConfigurationHash } from "../../../core/src/handlers/workflow-state.ts";
import { EffectExecutor } from "../executor/executor.ts";
import { createTestEffectStore, FakeSink, FakeTime } from "../executor/testing.ts";

class FakeSession implements AgentSession {
  readonly nativeThreadId = "thr-1";
  ev: ((e: AgentEvent, seq: number) => void)[] = [];
  out: ((d: OutputDelta) => void)[] = [];
  exits: ((i: { code: number | null; signal: string | null }) => void)[] = [];
  turns: { turnId: string; text: string }[] = [];
  onEvent(l: (e: AgentEvent, seq: number) => void) {
    this.ev.push(l);
  }
  onOutput(l: (d: OutputDelta) => void) {
    this.out.push(l);
  }
  onExit(l: (i: { code: number | null; signal: string | null }) => void) {
    this.exits.push(l);
  }
  async startTurn(i: { turnId: string; text: string }) {
    this.turns.push(i);
  }
  async steer() {
    return "steered" as const;
  }
  async interrupt() {}
  async respond() {}
  async close() {}
  emit(e: AgentEvent, seq: number) {
    for (const l of this.ev) l(e, seq);
  }
}

function setup(host = false, opts: { headCommit?: (ws: { path: string }) => Promise<string | null> } = {}) {
  const sim = new CoreSim();
  const prj = sim.run("user", { type: "project.create", payload: { name: "p", rootPath: "/tmp/p", isGitRepo: true } }).result as { projectId: string; workspaceId: string };
  const dotId = (sim.run("user", { type: "dot.create", payload: { name: "d", workflowPolicy: "off", model: { provider: "faux", modelId: "m" }, projectIds: [prj.projectId] } }).result as { dotId: string }).dotId;
  sim.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce: "n", systemPrompt: "s", tools: [] } } });
  const agentId = (sim.run("dot", { type: "agent.spawn", payload: { dotId, workspaceId: prj.workspaceId, title: "t", brief: "做事", preset: "workspace_write" } }).result as { agentId: string }).agentId;
  if (host) Object.assign(sim.state.get("agents", agentId)!, { executionKind: "host", workspaceId: null, hostEnvironment: { generation: 1, state: "ready", error: null }, preset: "read_only" });
  const submitted: Command[] = [];
  const submitWaiters: (() => void)[] = [];
  const sink = {
    async submit(cmd: Command): Promise<CommandOutcome> {
      submitted.push(cmd);
      for (const w of submitWaiters.splice(0)) w();
      return { status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false };
    },
  };
  const session = new FakeSession();
  const opened: OpenSessionInput[] = [];
  const inner: ProcessManager = {
    async spawn(spec: SpawnSpec): Promise<ManagedChild> {
      return { processId: `prc_${spec.generation}`, pid: 1, write() {}, closeStdin() {}, onStdout() {}, onStderr() {}, exited: new Promise(() => {}) };
    },
    async terminate() {},
  };
  const recorder = new SpawnRecorder(inner);
  const driver: AgentDriver = {
    kind: "codex",
    capabilities: CODEX_CAPABILITIES,
    async probe() {
      return { version: null, loggedIn: null, models: [], windowsSandbox: null, message: null };
    },
    async openSession(input) {
      opened.push(input);
      await recorder.spawn({ machine: { kind: "local" }, owner: { kind: "agent", id: input.agentId }, agentId: input.agentId, generation: input.generation, command: "codex", args: [], cwd: input.cwd, env: {} });
      return session;
    },
  };
  const dataDir = mkdtempSync(join(tmpdir(), "od-sup-"));
  const driverFor: [string, string | null][] = [];
  const touched: string[] = [];
  const heads: string[] = [];
  const workspaceState = { head: "head1", trackedDirty: false };
  const sup = new AgentSupervisor(
    {
      drivers: {
        driverFor: (runtimeId, machineId) => {
          driverFor.push([runtimeId, machineId]);
          return driver;
        },
        reload() {},
      },
      store: sim.state as unknown as ReadStore,
      sink,
      clock: { now: () => sim.now, nowMs: () => Date.parse(sim.now) },
      paths: resolvePaths(dataDir, join(dataDir, "..", `${basename(dataDir)}-master.key`)),
      output: new MemoryOutputFeed(),
      activity: { touch: (id) => touched.push(id), lastActivity: () => null },
      mcp: { url: () => "http://127.0.0.1:1/mcp", issueToken: () => "tok", revokeAgent() {} },
      processes: inner,
      denyRead: () => ["/secret"],
      agentEnv: (network): Record<string, string> => (network ? { HTTPS_PROXY: "http://proxy" } : {}),
      headCommit: opts.headCommit ?? (async (ws) => { heads.push(ws.path); return "head1"; }),
      // 服务器上的 Agent（m7 P1）：临时目录按服务器算、由助手建；这里不给目录
      remoteDirs: { agentTmpDir: () => null, mkdirp: async () => {} },
      // 服务器上的 Agent 的拒绝读取、环境、汇报地址（m7 A1）：按服务器算
      remoteAgents: {
        denyRead: async (machineId, runtimeId) => [`/home/u/.ssh#${machineId}#${runtimeId}`],
        agentEnv: (machineId, network): Record<string, string> => (network ? { HTTPS_PROXY: `http://remote-proxy#${machineId}` } : {}),
        agentInheritEnv: (_machineId, network) => (network ? ["https_proxy", "NO_PROXY"] : []),
        mcpUrl: () => "http://127.0.0.1:4567/mcp",
      },
      repairWorkspaceHead: async () => workspaceState.trackedDirty ? null : workspaceState.head,
      workflowWorkspaceState: async () => workspaceState,
      agentTmpDir: (id, preset) => agentTmpDir(join(dataDir, "tmp"), "linux", id, preset),
    },
    recorder,
  );
  return { sim, agentId, sup, session, submitted, submitWaiters, opened, touched, dataDir, heads, workspaceState, driverFor };
}

async function expectMissingAck(t: ReturnType<typeof setup>, agentId: string, send: () => Promise<unknown>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let accepted!: () => void;
    const sent = new Promise<void>(resolve => { accepted = resolve; });
    let reply!: () => void;
    const native = vi.spyOn(t.session, "startTurn").mockImplementationOnce(() => {
      accepted();
      return new Promise<void>(resolve => { reply = resolve; });
    });
    const close = vi.spyOn(t.session, "close").mockImplementation(() => new Promise<void>(() => {}));
    const result = send();
    const failed = expect(result).rejects.toMatchObject({ name: "EffectFatalError", failureKind: "workflow_outcome_unknown" });
    await sent;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(t.sup.isLive(agentId)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(t.sup.isLive(agentId)).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    // 模拟原生回执迟到，旧连接又上报运行及完成。不能重新激活或发起第二次付费调用。
    reply();
    const turnId = t.sim.get("agents", agentId).currentTurnId!;
    t.session.emit({ type: "turn.updated", status: "running", turnId, nativeTurnId: "late" }, 1);
    t.session.emit({ type: "turn.terminal", status: "completed", turnId, nativeTurnId: "late", failure: null }, 2);
    await t.sup.idle();
    expect(t.submitted).toHaveLength(1);
    expect(t.submitted[0]?.body).toMatchObject({ type: "agent.event.ingest", payload: { event: { type: "turn.terminal" } } });
    expect(native).toHaveBeenCalledTimes(1);
    expect(t.sup.isLive(agentId)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
}

describe("AgentSupervisor", () => {
  it.each(["stable", "moved", "dirty", "unknown", "expired", "timeout"])("T12 发出返工前重新核实同一会话、工作区与授权 (%s)", async variant => {
    const t = setup();
    const { sim, sup, session } = t;
    try {
      const { dotId, workspaceId: root } = sim.get("agents", t.agentId);
      const projectId = sim.get("workspaces", root!).projectId;
      sim.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
      const { workspaceId } = sim.run("dot", { type: "workspace.request", payload: {
        dotId: dotId!, projectId, kind: "worktree", shortName: "repair",
      } }).result as { workspaceId: string };
      sim.succeed(sim.one("workspace.create_worktree"), { path: join(t.dataDir, "work"), branch: "work", headCommit: "head1" });
      const { requestId } = sim.run("user", { type: "command_config.propose", payload: {
        projectId, kind: "check", name: "audit", commandLine: "run audit",
      } }).result as { requestId: string };
      sim.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
      const cfg = sim.state.find("commandConfigs", { projectId, kind: "check", status: "approved" })[0]!;
      const { workOrderIds: [id] } = sim.run("user", { type: "goal.create", payload: { title: "修复", items: [{
        dotId: dotId!, title: "修复", description: "恢复兼容", criteria: ["通过"], criterionRules: [{ checkName: cfg.name }],
        scope: { kind: "project", projectId, workspaceId }, budgetUsd: 1,
      }] } }).result as { workOrderIds: [string] };
      sim.run("user", { type: "work_order.dispatch", payload: { workOrderId: id, revision: 1, runtimeId: "rt:codex",
        preset: "workspace_write", repair: { checkId: cfg.id, checkVersion: cfg.updatedAt, expectedExit: 1,
          budgetUsd: 1, strategy: "implementation" } } });
      const agentId = sim.get("workOrders", id).managed!.agentId!;
      const approval = sim.get("agents", agentId).spawnApprovalRequestId;
      if (approval) sim.run("user", { type: "request.respond", payload: { requestId: approval, by: "user", optionId: "approve" } });
      const ctx = { attempt: 1, signal: new AbortController().signal };
      const start = sim.one("agent.start", e => "agentId" in e.body.payload && e.body.payload.agentId === agentId);
      sim.succeed(start, await sup.handlers()["agent.start"](start as never, ctx) as never);
      const { currentTurnId: turn, generation } = sim.get("agents", agentId);
      const turnId = turn!;
      sim.ingest(agentId, { type: "turn.updated", turnId, status: "running", nativeTurnId: "t1" });
      sim.run("mcp", { type: "agent.report.submit", payload: { agentId, generation, report: { status: "done", summary: "完成" } } });
      sim.run("runtime", { type: "agent.spend.record", payload: { agentId, turnId, spend: {
        seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0,
        model: "test", costUsd: 0.1, source: "token_estimate", priceRef: "meter", complete: true,
      } } });
      sim.ingest(agentId, { type: "turn.terminal", turnId, nativeTurnId: "t1", status: "completed", failure: null });
      const head = "a".repeat(40);
      sim.succeed(sim.one("checkpoint.commit"), { commit: head, head, skipped: null, excludedLarge: [], excludedArtifacts: [] });
      sim.succeed(sim.one("check_run.execute"), { status: "failed", results: [{ commandConfigId: cfg.id, name: cfg.name,
        commandLine: cfg.commandLine, status: "failed", exitCode: 1, durationMs: 20, outputTail: "", outputFile: null }],
        artifacts: [], tree: "tree", headCommit: head });
      const send = sim.one("agent.send");
      expect(send.body.payload).toMatchObject({ agentId, repair: true });
      t.workspaceState.head = variant === "moved" ? "b".repeat(40) : head;
      t.workspaceState.trackedDirty = variant === "dirty";
      if (variant === "expired") sim.advance(1_900_000);
      if (variant === "timeout") {
        await expectMissingAck(t, agentId, async () => sup.handlers()["agent.send"](send as never, ctx));
        expect(t.opened).toHaveLength(1);
        return;
      }
      const native = vi.spyOn(session, "startTurn");
      if (variant === "unknown") native.mockRejectedValueOnce(new Error("lost reply"));
      const sending = sup.handlers()["agent.send"](send as never, ctx);
      if (variant === "stable") await expect(sending).resolves.toEqual({});
      else await expect(sending).rejects.toMatchObject({ name: "EffectFatalError",
        failureKind: variant === "unknown" ? "workflow_outcome_unknown" : "config_mismatch" });
      expect(native).toHaveBeenCalledTimes(["stable", "unknown"].includes(variant) ? 1 : 0);
      expect(t.opened).toHaveLength(1);
    } finally { rmSync(t.dataDir, { recursive: true, force: true }); }
  });
  it.each(["match", "missing", "mismatch", "resume"])("T24 受管 Codex 以线程回执核对派发模型 (%s)", async variant => {
    const t = setup();
    const { sim, sup, session } = t;
    try {
      const { dotId, workspaceId } = sim.get("agents", t.agentId);
      const projectId = sim.get("workspaces", workspaceId!).projectId;
      sim.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
      const { workOrderIds: [id] } = sim.run("user", { type: "goal.create", payload: { title: "复查", items: [{
        dotId: dotId!, title: "复查", description: "核对提交", criteria: ["通过"],
        scope: { kind: "project", projectId, workspaceId: workspaceId! },
      }] } }).result as { workOrderIds: [string] };
      sim.run("user", { type: "work_order.dispatch", payload: { workOrderId: id, revision: 1, runtimeId: "rt:codex", preset: "read_only" } });
      const agentId = sim.get("workOrders", id).managed!.agentId!;
      const agent = sim.get("agents", agentId);
      Object.assign(agent, { model: "requested", nativeThreadId: variant === "resume" ? "old" : null });
      if (variant !== "missing") Object.assign(session, { openedModel: variant === "match" ? "requested" : "other" });
      const close = vi.spyOn(session, "close").mockImplementation(() => new Promise<void>(() => {}));
      const ctx = { attempt: 1, signal: new AbortController().signal };
      const effect = sim.one("agent.start", e => "agentId" in e.body.payload && e.body.payload.agentId === agentId);
      const result = variant === "resume"
        ? sup.handlers()["agent.ensure_session"]({ body: { payload: { agentId, generation: agent.generation,
          turn: { turnId: agent.currentTurnId, text: "复查" } } } } as never, ctx)
        : sup.handlers()["agent.start"](effect as never, ctx);
      if (variant === "match") await expect(result).resolves.toMatchObject({ nativeThreadId: "thr-1" });
      else await expect(result).rejects.toMatchObject({ failureKind: "config_mismatch" });
      expect(t.opened[0]?.model).toBe("requested");
      expect(session.turns).toHaveLength(variant === "match" ? 1 : 0);
      expect(close).toHaveBeenCalledTimes(variant === "match" ? 0 : 1);
      expect(sup.isLive(agentId)).toBe(variant === "match");
    } finally { rmSync(t.dataDir, { recursive: true, force: true }); }
  });
  it.each(["reject", "timeout"])("T13 未收到受管首轮回执时不重发 (%s)", async variant => {
    const t = setup();
    try {
      const { sim, sup, session } = t;
      const { dotId, workspaceId } = sim.get("agents", t.agentId);
      const projectId = sim.get("workspaces", workspaceId!).projectId;
      sim.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
      const { workOrderIds: [id] } = sim.run("user", { type: "goal.create", payload: { title: "复查", items: [{
        dotId: dotId!, title: "复查", description: "核对提交", criteria: ["通过"],
        scope: { kind: "project", projectId, workspaceId: workspaceId! },
      }] } }).result as { workOrderIds: [string] };
      sim.run("user", { type: "work_order.dispatch", payload: { workOrderId: id, revision: 1, runtimeId: "rt:codex", preset: "read_only" } });
      const agentId = sim.get("workOrders", id).managed!.agentId!;
      const effect = sim.one("agent.start", e => "agentId" in e.body.payload && e.body.payload.agentId === agentId);
      if (variant === "timeout") {
        await expectMissingAck(t, agentId, async () => sup.handlers()["agent.start"](effect as never, { attempt: 1, signal: new AbortController().signal }));
        return;
      }
      const start = vi.spyOn(session, "startTurn").mockRejectedValue(new Error("after acceptance"));
      await expect(sup.handlers()["agent.start"](effect as never, { attempt: 1, signal: new AbortController().signal }))
        .rejects.toMatchObject({ name: "EffectFatalError", failureKind: "workflow_outcome_unknown" });
      expect(start).toHaveBeenCalledTimes(1);
    } finally { rmSync(t.dataDir, { recursive: true, force: true }); }
  });
  it.each(["changed", "missing", "during-open", "stable"])("T10 核对已确认的步骤提交，变化时不发送付费轮次 (%s)", async variant => {
    let reads = 0;
    const t = setup(false, { headCommit: async () => {
      reads++;
      if (variant === "missing") return null;
      return variant === "changed" || (variant === "during-open" && reads > 1) ? "b".repeat(40) : "a".repeat(40);
    } });
    const { sim, sup, session, opened, agentId: first, dataDir } = t;
    try {
      const { dotId, workspaceId } = sim.get("agents", first);
      const projectId = sim.get("workspaces", workspaceId!).projectId;
      sim.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
      const { workOrderIds: [id] } = sim.run("user", { type: "goal.create", payload: { title: "复查", items: [{
        dotId: dotId!, title: "复查", description: "核对提交", criteria: ["通过"],
        scope: { kind: "project", projectId, workspaceId: workspaceId! },
        steps: [{ title: "执行", kind: "execute", dependsOn: [] }, { title: "复核", kind: "review", dependsOn: [0] }],
      }] } }).result as { workOrderIds: [string] };
      sim.run("user", { type: "work_order.dispatch", payload: { workOrderId: id, revision: 1, stepId: "s1", runtimeId: "rt:codex", preset: "read_only" } });
      const order = sim.get("workOrders", id);
      sim.state.applyEvent({ type: "work_order.updated", payload: { ...order, managed: { ...order.managed!, verifiedHead: "a".repeat(40) } } });
      const start = sim.one("agent.start", e => "agentId" in e.body.payload && e.body.payload.agentId === order.managed!.agentId);
      const result = sup.handlers()["agent.start"](start as never, { attempt: 1, signal: new AbortController().signal });
      if (variant === "stable") await expect(result).resolves.toMatchObject({ headCommit: "a".repeat(40) });
      else await expect(result).rejects.toMatchObject({ failureKind: "config_mismatch" });
      expect(opened).toHaveLength(variant === "during-open" || variant === "stable" ? 1 : 0);
      expect(session.turns).toHaveLength(variant === "stable" ? 1 : 0);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it.each([
    ["accept", false], ["accept", true], ["answer", true], ["decline", true],
  ] as const)("agent.respond 出队时复核前置依据，始终保留拒绝 (%s, cleared=%s)", async (option, cleared) => {
    const { sim, sup, session, agentId: first, dataDir } = setup();
    try {
      const { dotId, workspaceId } = sim.get("agents", first);
      const projectId = sim.get("workspaces", workspaceId!).projectId;
      const item = { dotId: dotId!, title: "核对", description: "核对来源", criteria: ["通过"] };
      sim.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
      const { workOrderIds: [a, b] } = sim.run("user", { type: "goal.create", payload: { title: "审查", items: [
        { ...item, scope: { kind: "materials" } },
        { ...item, scope: { kind: "project", projectId, workspaceId: workspaceId! }, dependsOn: [0] },
      ] } }).result as { workOrderIds: [string, string] };
      sim.run("user", { type: "work_order.review", payload: { workOrderId: a, revision: 1, criterionId: "r1-c1", status: "passed", evidence: "来源" } });
      sim.run("user", { type: "work_order.dispatch", payload: { workOrderId: b, revision: 1, runtimeId: "rt:codex", preset: "read_only" } });
      const agentId = sim.get("workOrders", b).managed!.agentId!;
      const start = sim.one("agent.start", e => "agentId" in e.body.payload && e.body.payload.agentId === agentId);
      const ctx = { attempt: 1, signal: new AbortController().signal };
      const handlers = sup.handlers();
      sim.succeed(start, await handlers["agent.start"](start as never, ctx));
      const turnId = sim.get("agents", agentId).currentTurnId!;
      sim.ingest(agentId, { type: "turn.updated", turnId, status: "running", nativeTurnId: "t1" });
      const requestId = "req:codex:b:1:1";
      sim.ingest(agentId, { type: "request.updated", turnId, request: {
        id: requestId, status: "pending", title: "核对", body: "是否继续", hasFullText: true, isBlocking: true,
        nativeParams: {}, itemNativeId: null,
        ...(option === "answer" ? { kind: "agent_question", nativeMethod: "item/tool/requestUserInput", options: [] } :
          { kind: "agent_approval", nativeMethod: "item/commandExecution/requestApproval", options: [{ id: "accept", label: "批准" }, { id: "decline", label: "拒绝" }] }),
      } });
      sim.run("user", { type: "request.respond", payload: { requestId, by: "user", ...(option === "answer" ? { text: "继续" } : { optionId: option }) } });
      const respond = sim.one("agent.respond");
      if (cleared) {
        const upstream = sim.get("workOrders", a);
        const m = upstream.managed!;
        sim.state.applyEvent({ type: "work_order.updated", payload: { ...upstream, managed: { ...m,
          criteria: m.criteria.map(c => ({ ...c, evidence: undefined, evidenceClearedAt: sim.now })),
        } } });
      }
      const sent = vi.spyOn(session as AgentSession, "respond");
      const result = handlers["agent.respond"](respond as never, ctx);
      if (!cleared || option === "decline") {
        await expect(result).resolves.toEqual({});
        expect(sent).toHaveBeenCalledWith({ requestId, response: { kind: "decision", optionId: option } });
      } else {
        await expect(result).rejects.toMatchObject({ name: "EffectFatalError", failureKind: "config_mismatch", message: expect.stringContaining("验收依据已清除") });
        expect(sent).not.toHaveBeenCalled();
      }
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it.each([false, true])("Codex 开会话在总开关 %s 时选择原生审核，不要求独立模型", async (enabled) => {
    const t = setup();
    try {
      t.sim.run("user", { type: "settings.update", payload: { patch: { approvalReview: { enabled, model: null } } } });
      await t.sup.handlers()["agent.start"](t.sim.one("agent.start") as never, { attempt: 1, signal: new AbortController().signal });
      expect(t.opened[0]!.nativeAutoReview).toBe(enabled ? true : undefined);
      expect(t.opened[0]!.preset).toBe("workspace_write");
      expect(t.opened[0]!.denyRead).toEqual(["/secret"]);
    } finally { rmSync(t.dataDir, { recursive: true, force: true }); }
  });
  it.each(["agent.start", "agent.ensure_session", "agent.send", "agent.followup_report", "agent.steer"] as const)("%s 工作流原生已接受但应答超时，不由Executor重放", async (type) => {
    const t = setup();
    const effects = createTestEffectStore();
    const sink = new FakeSink();
    const time = new FakeTime(t.sim.now);
    const executor = new EffectExecutor({ effects: effects.store, sink, handlers: t.sup.handlers(), clock: time, scheduler: time, maxAttempts: () => 2, backoff: () => 0 });
    try {
      const a = t.sim.state.get("agents", t.agentId)!;
      const operation = WorkflowOperation.parse({ id: "op_design", revision: 1, kind: "design", status: "running", operationKey: "design-once", agentId: a.id, turnId: a.currentTurnId, turnIds: [a.currentTurnId!], createdAt: a.createdAt, updatedAt: a.updatedAt });
      const workflow = fx.workflow({ dotId: a.dotId!, workspaceId: a.workspaceId!, state: "designing", authorizedAt: a.createdAt, authorizedBy: "user", operations: [operation], activeOperationId: operation.id, designTurnsUsed: 1 });
      workflow.plan.design = { runtimeId: a.runtimeId, model: "codex-test", preset: a.preset, network: a.network };
      workflow.plan.limits.maxDesignTurns = 1;
      workflow.approvedPlanHash = workflowPlanHash(workflow);
      Object.assign(a, { workOrderId: workflow.workOrderId, model: "codex-test", workflowId: workflow.id, workflowOperationId: operation.id, workflowRole: "design" });
      t.sim.state.applyEvent({ type: "workflow.updated", payload: workflow });
      t.sim.state.applyEvent({ type: "work_order.updated", payload: fx.workOrder({ id: workflow.workOrderId, dotId: a.dotId!, executionPolicy: { mode: "ask_before_design_build", strategy: "workflow", workflowId: workflow.id, singleRuntimeId: null, singleModel: null, singleConfigHash: null } }) });
      const start = t.sim.one("agent.start");
      if (type !== "agent.start") {
        await t.sup.handlers()["agent.start"](start as never, {} as never);
        a.nativeThreadId = t.session.nativeThreadId;
      }
      let nativeCalls = 0;
      t.session.startTurn = async (input) => { nativeCalls++; t.session.turns.push(input); throw new Error("timeout after native accepted"); };
      t.session.steer = async () => { nativeCalls++; throw new Error("timeout after native accepted"); };
      const common = { agentId: a.id, turnId: a.currentTurnId!, text: "已授权的同一轮" };
      const body: EffectBody = type === "agent.start" ? start.body
        : type === "agent.ensure_session" ? { type, payload: { agentId: a.id, generation: a.generation, turn: { turnId: common.turnId, text: common.text } } }
        : type === "agent.followup_report" ? { type, payload: common }
        : { type, payload: { ...common, outboxIds: [] } };
      const effectId = "eff:workflow-unknown";
      effects.store.insert({ effectId, commandId: "cmd:test", queueKey: effectQueueKey(body, effectId), body, availableAt: time.now(), createdAt: time.now() });
      executor.start();
      await executor.drain();
      expect(nativeCalls).toBe(1);
      expect(effects.store.get(effectId)).toMatchObject({ status: "failed", attemptCount: 1 });
      expect(sink.ofType("effect.result")[0]!.body.payload).toMatchObject({ outcome: "failed", result: { failureKind: "workflow_outcome_unknown" } });
      expect(t.sim.state.get("workflows", workflow.id)!.designTurnsUsed).toBe(1);
    } finally {
      await executor.stop(); effects.db.close(); t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true });
    }
  });

  it("普通Agent的原生一般异常仍沿用Executor重试策略", async () => {
    const t = setup();
    const effects = createTestEffectStore();
    const sink = new FakeSink();
    const time = new FakeTime(t.sim.now);
    const executor = new EffectExecutor({ effects: effects.store, sink, handlers: t.sup.handlers(), clock: time, scheduler: time, maxAttempts: () => 2, backoff: () => 0 });
    try {
      let nativeCalls = 0;
      t.session.startTurn = async (input) => { nativeCalls++; if (nativeCalls === 1) throw new Error("ordinary retryable failure"); t.session.turns.push(input); };
      const start = t.sim.one("agent.start");
      effects.store.insert({ effectId: start.effectId, commandId: "cmd:test", queueKey: start.queueKey, body: start.body, availableAt: time.now(), createdAt: time.now() });
      executor.start(); await executor.drain();
      expect(nativeCalls).toBe(2);
      expect(effects.store.get(start.effectId)).toMatchObject({ status: "succeeded", attemptCount: 2 });
    } finally {
      await executor.stop(); effects.db.close(); t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true });
    }
  });

  it("工作流启动带完整冻结设计，后续发送与已有会话恢复都重新核对输入摘要", async () => {
    const t = setup();
    try {
      const a = t.sim.state.get("agents", t.agentId)!;
      const artifact = fx.workflowArtifact({ dotId: a.dotId!, workspaceId: a.workspaceId!, baseCommit: "head1" });
      const operation = WorkflowOperation.parse({ id: "op_implementation", revision: 1, kind: "implementation", status: "queued", operationKey: "implementation-once", agentId: a.id, turnId: a.currentTurnId, designArtifactId: artifact.id, createdAt: a.createdAt, updatedAt: a.updatedAt });
      const workflow = fx.workflow({ dotId: a.dotId!, workspaceId: a.workspaceId!, state: "implementing", authorizedAt: a.createdAt, authorizedBy: "user", approvedPlanHash: "approved", operations: [operation], activeOperationId: operation.id });
      const runtime = fx.agentRuntime({ id: a.runtimeId, kind: "codex", status: { state: "ready" } });
      t.sim.state.applyEvent({ type: "runtime.updated", payload: runtime });
      workflow.runtimeSnapshot = [{ runtimeId: runtime.id, accountId: runtime.accountId, kind: runtime.kind, configHash: runtimeConfigurationHash(runtime, t.sim.state) }];
      workflow.approvedPlanHash = workflowPlanHash(workflow);
      Object.assign(a, { workOrderId: workflow.workOrderId, model: "codex-test", workflowId: workflow.id, workflowOperationId: operation.id, workflowRole: "implementation" });
      t.sim.state.applyEvent({ type: "workflow.updated", payload: workflow });
      t.sim.state.applyEvent({ type: "work_order.updated", payload: fx.workOrder({ id: workflow.workOrderId, dotId: a.dotId!, executionPolicy: { mode: "ask_before_design_build", strategy: "workflow", workflowId: workflow.id, singleRuntimeId: null, singleModel: null, singleConfigHash: null } }) });
      t.sim.state.applyEvent({ type: "workflow_artifact.recorded", payload: artifact });
      await t.sup.handlers()["agent.start"](t.sim.one("agent.start") as never, {} as never);
      const input = workflowInputPaths(t.dataDir, { workflowId: workflow.id, revision: 1, artifactId: artifact.id, contentHash: artifact.contentHash });
      expect(readFileSync(input.file, "utf8")).toBe(artifact.body);
      expect(t.opened[0]!.developerInstructions).toContain(input.file);
      expect(t.session.turns[0]!.text).toContain(artifact.contentHash);
      t.sim.state.applyEvent({ type: "runtime.updated", payload: { ...runtime, enabled: false } });
      await expect(t.sup.handlers()["agent.send"]({ body: { payload: { agentId: a.id, turnId: "next-turn", text: "继续" } } } as never, {} as never)).rejects.toThrow("执行器、账号或权限配置已改变");
      t.sim.state.applyEvent({ type: "runtime.updated", payload: runtime });
      t.sim.state.applyEvent({ type: "workflow_artifact.recorded", payload: { ...artifact, body: "changed without updating hash" } });
      await expect(t.sup.handlers()["agent.send"]({ body: { payload: { agentId: a.id, turnId: "next-turn", text: "继续" } } } as never, {} as never)).rejects.toThrow("哈希不符");
      Object.assign(a, { nativeThreadId: "thr-1" });
      await expect(t.sup.handlers()["agent.ensure_session"]({ body: { payload: { agentId: a.id, generation: a.generation, turn: null } } } as never, {} as never)).rejects.toThrow("哈希不符");
      expect(t.session.turns).toHaveLength(1);
    } finally { t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true }); }
  });

  it("咨询项目出现tracked改动时不打开模型会话", async () => {
    const t = setup();
    try {
      const a = t.sim.state.get("agents", t.agentId)!;
      const artifact = fx.workflowArtifact({ dotId: a.dotId!, workspaceId: a.workspaceId! });
      const operation = WorkflowOperation.parse({ id: "op_consult", revision: 1, kind: "consultation", status: "queued", operationKey: "consult-once", agentId: a.id, turnId: a.currentTurnId, designArtifactId: artifact.id, baseCommit: "head1", createdAt: a.createdAt, updatedAt: a.updatedAt });
      const workflow = fx.workflow({ dotId: a.dotId!, workspaceId: a.workspaceId!, state: "consulting", authorizedAt: a.createdAt, authorizedBy: "user", approvedPlanHash: "approved", operations: [operation], activeOperationId: operation.id });
      workflow.plan.design = { runtimeId: a.runtimeId, model: "codex-test", preset: "read_only", network: false };
      workflow.approvedPlanHash = workflowPlanHash(workflow);
      Object.assign(a, { preset: "read_only", workOrderId: workflow.workOrderId, model: "codex-test", workflowId: workflow.id, workflowOperationId: operation.id, workflowRole: "consultation" });
      t.sim.state.applyEvent({ type: "workflow.updated", payload: workflow });
      t.sim.state.applyEvent({ type: "work_order.updated", payload: fx.workOrder({ id: workflow.workOrderId, dotId: a.dotId!, executionPolicy: { mode: "ask_before_design_build", strategy: "workflow", workflowId: workflow.id, singleRuntimeId: null, singleModel: null, singleConfigHash: null } }) });
      t.sim.state.applyEvent({ type: "workflow_artifact.recorded", payload: artifact });
      t.workspaceState.trackedDirty = true;
      await expect(t.sup.handlers()["agent.start"](t.sim.one("agent.start") as never, {} as never)).rejects.toThrow("项目检查点已变化");
      expect(t.opened).toEqual([]);
    } finally { rmSync(t.dataDir, { recursive: true, force: true }); }
  });

  it("电脑任务使用独立持久目录，不查 Git，传精确工作根和独立 tmp，指令不承诺提交", async () => {
    const t = setup(true);
    try {
      const paths = await prepareHostEnvironment(t.dataDir, t.agentId, 1);
      const result = await t.sup.handlers()["agent.start"](t.sim.one("agent.start") as never, { attempt: 1, signal: new AbortController().signal });
      expect(t.heads).toEqual([]);
      expect(result).toMatchObject({ headCommit: null, environmentGeneration: 1 });
      expect(t.opened[0]).toMatchObject({ executionKind: "host", cwd: paths.cwd, writeRoots: [paths.cwd, paths.outputDir, paths.tmpDir], tmpDir: paths.tmpDir });
      expect(t.opened[0]!.developerInstructions).toContain("submit_report");
      expect(t.opened[0]!.developerInstructions).not.toContain("替你做检查点提交");
      expect(t.opened[0]!.developerInstructions).toContain(JSON.stringify(process.execPath));
      expect(t.opened[0]!.developerInstructions).toContain("statfsSync");
    } finally { await t.sup.handlers()["agent.close_idle"]({ body: { payload: { agentId: t.agentId, generation: 1 } } } as never, {} as never); rmSync(t.dataDir, { recursive: true, force: true }); }
  });

  it("ready 环境实际丢失时拒绝启动，不重建、不调用驱动", async () => {
    const t = setup(true);
    try {
      await expect(t.sup.handlers()["agent.start"](t.sim.one("agent.start") as never, {} as never)).rejects.toMatchObject({ failureKind: "environment_missing" });
      expect(t.opened).toEqual([]);
      expect(t.heads).toEqual([]);
    } finally { rmSync(t.dataDir, { recursive: true, force: true }); }
  });

  it("原生线程不能跨环境恢复，旧进程代数不能启动", async () => {
    const t = setup(true);
    try {
      await prepareHostEnvironment(t.dataDir, t.agentId, 1);
      const a = t.sim.state.get("agents", t.agentId)!;
      Object.assign(a, { nativeThreadId: "thr_old", nativeThreadEnvironmentGeneration: 2 });
      await expect(t.sup.handlers()["agent.ensure_session"]({ body: { payload: { agentId: a.id, generation: a.generation } } } as never, {} as never)).rejects.toMatchObject({ failureKind: "no_session" });
      await expect(t.sup.handlers()["agent.start"]({ body: { payload: { agentId: a.id, generation: a.generation + 1 } } } as never, {} as never)).rejects.toMatchObject({ failureKind: "config_mismatch" });
      expect(t.opened).toEqual([]);
    } finally { rmSync(t.dataDir, { recursive: true, force: true }); }
  });
  it("agent.start 开会话、发简报、事件转成去重编号的 ingest 命令", async () => {
    const { sim, agentId, sup, session, submitted, opened, touched, dataDir } = setup();
    const eff = sim.one("agent.start");
    const res = await sup.handlers()["agent.start"](eff as never, { attempt: 1, signal: new AbortController().signal });
    expect(res).toEqual({ nativeThreadId: "thr-1", processId: "prc_1", headCommit: "head1" });
    expect(session.turns[0]!.text).toBe("做事");
    expect(opened[0]!.mcpServers[0]!.bearerToken).toBe("tok");
    expect(opened[0]!.denyRead).toEqual(["/secret"]);
    expect(opened[0]!.env).toEqual({});
    // 工作区可写：私有临时目录先建好（只有自己能进），交给适配器（D-170）。
    const tmp = agentTmpDir(join(dataDir, "tmp"), "linux", agentId, "workspace_write")!;
    expect(opened[0]!.tmpDir).toBe(tmp);
    expect(statSync(tmp).isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(statSync(tmp).mode & 0o777).toBe(0o700);
    session.emit({ type: "turn.updated", turnId: "agt_x", status: "running", nativeTurnId: "n1" }, 7);
    await new Promise((r) => setTimeout(r, 0));
    expect(submitted[0]!.commandId).toBe(`cmd:ing:${agentId}:1:7`);
    expect(touched).toContain(agentId);
  });

  it("超长输出存成文件，事件里只留最后一部分", async () => {
    const { sim, sup, session, submitted, submitWaiters } = setup();
    await sup.handlers()["agent.start"](sim.one("agent.start") as never, { attempt: 1, signal: new AbortController().signal });
    const big = "x".repeat(20_000) + "END";
    session.emit(
      {
        type: "item.updated",
        turnId: null,
        item: { id: "itm:codex:a:1", nativeId: "1", type: "command", status: "completed", text: null, command: "ls", cwd: null, exitCode: 0, output: big, files: null, requestId: null },
      },
      1,
    );
    // 存文件是异步的：等这条事件真的提交了再看。
    if (submitted.length === 0) await new Promise<void>((r) => submitWaiters.push(r));
    const ev = (submitted[0]!.body as { payload: { event: { item: { output: string; outputFile: string } } } }).payload.event;
    expect(ev.item.output.length).toBe(8192);
    expect(ev.item.output.endsWith("END")).toBe(true);
    expect(readFileSync(ev.item.outputFile, "utf8")).toBe(big);
  });

  it("驱动给的 outputFile 丢掉，不拿来读（m7-spec 7.4）；短输出不存文件", async () => {
    const { sim, sup, session, submitted, submitWaiters } = setup();
    await sup.handlers()["agent.start"](sim.one("agent.start") as never, { attempt: 1, signal: new AbortController().signal });
    session.emit(
      {
        type: "item.updated",
        turnId: null,
        item: { id: "itm:codex:a:2", nativeId: "2", type: "command", status: "completed", text: null, command: "ls", cwd: null, exitCode: 0, output: "短", outputFile: "/home/u/.ssh/id_ed25519", files: null, requestId: null },
      },
      1,
    );
    if (submitted.length === 0) await new Promise<void>((r) => submitWaiters.push(r));
    const ev = (submitted[0]!.body as { payload: { event: { item: Record<string, unknown> } } }).payload.event;
    expect(ev.item.output).toBe("短");
    expect("outputFile" in ev.item).toBe(false);
  });

  it("headCommit：机器连不上抛 MachineUnavailableError（不当成没有 HEAD）；别的错照旧当 null", async () => {
    const { MachineUnavailableError } = await import("../remote/errors.ts");
    const down = setup(false, { headCommit: async () => { throw new MachineUnavailableError("mch_x", "服务器 gpu1 现在连不上"); } });
    await expect(down.sup.handlers()["agent.start"](down.sim.one("agent.start") as never, { attempt: 1, signal: new AbortController().signal })).rejects.toMatchObject({ name: "MachineUnavailableError" });
    expect(down.opened).toEqual([]);
    const broken = setup(false, { headCommit: async () => { throw new Error("没有 HEAD"); } });
    const res = await broken.sup.handlers()["agent.start"](broken.sim.one("agent.start") as never, { attempt: 1, signal: new AbortController().signal });
    expect(res).toMatchObject({ headCommit: null });
  });

  it("进程不在时 agent.send 以 no_session 失败，不重试", async () => {
    const { sup } = setup();
    await expect(
      sup.handlers()["agent.send"]({ body: { type: "agent.send", payload: { agentId: "ag_x", turnId: "t", text: "hi", outboxIds: [] } } } as never, {
        attempt: 1,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ failureKind: "no_session" });
  });

  // 里程碑 7（m7-spec 8.1、8.4、5.4，A1 块）：服务器上的 Agent 按它那台机器取驱动，拒绝读取、环境、汇报地址都按服务器算。
  it("服务器上的 Agent：driverFor 带机器，拒绝读取、环境、汇报地址用 remoteAgents 的，不用本机的", async () => {
    const t = setup();
    try {
      const machineId = "mch_00000000-0000-7000-8000-000000000001";
      const a = t.sim.state.get("agents", t.agentId)!;
      Object.assign(a, { machineId, runtimeId: `rt:codex@${machineId}`, effectiveNetwork: true });
      await t.sup.handlers()["agent.start"](t.sim.one("agent.start") as never, {} as never);
      expect(t.driverFor).toEqual([[`rt:codex@${machineId}`, machineId]]);
      const input = t.opened[0]!;
      expect(input.denyRead).toEqual([`/home/u/.ssh#${machineId}#rt:codex@${machineId}`]);
      expect(input.env).toEqual({ HTTPS_PROXY: `http://remote-proxy#${machineId}` });
      // 9.1：没填代理时代理变量只给名字，命令从 app-server 的环境里带（值由助手填）
      expect(input.inheritEnv).toEqual(["https_proxy", "NO_PROXY"]);
      expect(input.mcpServers[0]!.url).toBe("http://127.0.0.1:4567/mcp");
    } finally {
      t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true });
    }
  });

  // 里程碑 7 N1 块（m7-spec 8.3，D-349）：没有沙箱的服务器上 Codex 只能用完全访问。core 已经挡过，监工开会话前兜底。
  it("没有沙箱的服务器上的 Codex：不是完全访问的报 config_mismatch、不开进程；完全访问的照常开；沙箱能用的照常", async () => {
    const t = setup();
    try {
      const machineId = "mch_00000000-0000-7000-8000-000000000001";
      const put = (sandbox: { state: "ok" } | { state: "unavailable"; reason: string }) =>
        t.sim.state.applyEvent({ type: "machine.updated", payload: fx.machine({ id: machineId, name: "gpu1", facts: sampleFacts({ sandbox }) }) });
      put({ state: "unavailable", reason: "bwrap: setting up uid map: Permission denied" });
      const a = t.sim.state.get("agents", t.agentId)!;
      Object.assign(a, { machineId, runtimeId: `rt:codex@${machineId}`, preset: "workspace_write" });
      const start = t.sim.one("agent.start");
      await expect(t.sup.handlers()["agent.start"](start as never, {} as never)).rejects.toMatchObject({ failureKind: "config_mismatch", message: expect.stringContaining("服务器 gpu1 上 Codex 的沙箱用不了") });
      expect(t.opened).toHaveLength(0);
      Object.assign(a, { preset: "read_only" });
      await expect(t.sup.handlers()["agent.start"](start as never, {} as never)).rejects.toMatchObject({ failureKind: "config_mismatch" });
      expect(t.opened).toHaveLength(0);
      // 完全访问、还没开始干活、没有你批过的写明风险的卡片（动作排着时探测结果变了，N1 复核第 1 条）：不开
      Object.assign(a, { preset: "full_access", briefSent: false, createdBy: "dot", noSandboxRiskAccepted: undefined });
      await expect(t.sup.handlers()["agent.start"](start as never, {} as never)).rejects.toMatchObject({ failureKind: "config_mismatch", message: expect.stringContaining("写明这条风险") });
      expect(t.opened).toHaveLength(0);
      // 批的是没写这条风险的普通卡：一样不开
      const card = (id: string, data: Record<string, unknown>) =>
        t.sim.state.applyEvent({ type: "request.updated", payload: fx.request({ id, kind: "spawn_approval", agentId: t.agentId, dotId: a.dotId, responseCapability: "platform", status: "resolved", data, response: { decision: "approve" } as never }) });
      card("req_plain", { preset: "full_access" });
      await expect(t.sup.handlers()["agent.start"](start as never, {} as never)).rejects.toMatchObject({ failureKind: "config_mismatch" });
      expect(t.opened).toHaveLength(0);
      card("req_risk", { preset: "full_access", machineId, noSandboxRisk: "服务器 gpu1 上 Codex 的沙箱用不了" });
      await t.sup.handlers()["agent.start"](start as never, {} as never);
      expect(t.opened).toHaveLength(1);
      t.sup.forget(t.agentId);
      // 沙箱还没探测完（每次连上、重新检测都清掉重新探测）：当机器还没准备好，执行器挪后
      t.sim.state.applyEvent({ type: "machine.updated", payload: fx.machine({ id: machineId, name: "gpu1", facts: sampleFacts({ sandbox: null }) }) });
      await expect(t.sup.handlers()["agent.start"](start as never, {} as never)).rejects.toMatchObject({ name: "MachineUnavailableError", message: expect.stringContaining("还没探测完") });
      expect(t.opened).toHaveLength(1);
      put({ state: "ok" });
      Object.assign(a, { preset: "workspace_write" });
      await t.sup.handlers()["agent.start"](start as never, {} as never);
      expect(t.opened).toHaveLength(2);
    } finally {
      t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true });
    }
  });

  it("本机的 Agent：driverFor 的机器是 null，用本机的拒绝读取和汇报地址", async () => {
    const t = setup();
    try {
      await t.sup.handlers()["agent.start"](t.sim.one("agent.start") as never, {} as never);
      expect(t.driverFor[0]![1]).toBeNull();
      expect(t.opened[0]!.denyRead).toEqual(["/secret"]);
      expect(t.opened[0]!.mcpServers[0]!.url).toBe("http://127.0.0.1:1/mcp");
    } finally {
      t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true });
    }
  });

  it("服务器上的 Agent 没写条目：config_mismatch，不回落本机的 rt:codex", async () => {
    const t = setup();
    try {
      const a = t.sim.state.get("agents", t.agentId)!;
      Object.assign(a, { machineId: "mch_00000000-0000-7000-8000-000000000001", runtimeId: "" });
      await expect(t.sup.handlers()["agent.start"](t.sim.one("agent.start") as never, {} as never)).rejects.toMatchObject({ failureKind: "config_mismatch" });
      expect(t.driverFor).toHaveLength(0);
      expect(t.opened).toHaveLength(0);
    } finally {
      t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true });
    }
  });

  // 里程碑 7（m7-spec 1.2，K3 块）：工作流这一版不用在服务器上的项目上；core 已拒提案，监工兜底。
  it.each(["agent", "project"] as const)("带着 workflowId 的远端 Agent（%s 上记着机器）开会话报 config_mismatch，不开进程", async (where) => {
    const t = setup();
    try {
      const machineId = "mch_00000000-0000-7000-8000-000000000001";
      const a = t.sim.state.get("agents", t.agentId)!;
      Object.assign(a, { workflowId: "wf_remote", ...(where === "agent" ? { machineId } : {}) });
      if (where === "project") {
        const ws = t.sim.state.get("workspaces", a.workspaceId!)!;
        Object.assign(t.sim.state.get("projects", ws.projectId)!, { machineId });
      }
      const start = t.sim.one("agent.start");
      await expect(t.sup.handlers()["agent.start"](start as never, {} as never)).rejects.toMatchObject({ failureKind: "config_mismatch", message: expect.stringContaining("服务器上的项目") });
      expect(t.opened).toHaveLength(0);
      // 不带 workflowId 的照常开会话：这条拦截只挡工作流。
      Object.assign(a, { workflowId: null });
      await t.sup.handlers()["agent.start"](start as never, {} as never);
      expect(t.opened).toHaveLength(1);
    } finally {
      t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true });
    }
  });
});

// S7 uses the production supervisor and a fake native session; no network or model calls.
it.each(["success", "stop", "exhausted", "authorization", "deadline", "preflight"] as const)("A43 original managed preflight waits are bounded and cancellable (%s)", async mode => {
  const t = setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const { sim, sup, session } = t;
    const original = sim.get("agents", t.agentId);
    const workspaceId = original.workspaceId!;
    const projectId = sim.get("workspaces", workspaceId).projectId;
    sim.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
    const { workOrderIds: [id] } = sim.run("user", { type: "goal.create", payload: { title: "等待", items: [{
      dotId: original.dotId!, title: "核实", description: "只读核实", criteria: ["核对完成"],
      scope: { kind: "project", projectId, workspaceId },
    }] } }).result as { workOrderIds: [string] };
    sim.run("user", { type: "work_order.dispatch", payload: { workOrderId: id, revision: 1, runtimeId: "rt:codex", preset: "read_only" } });
    const agentId = sim.get("workOrders", id).managed!.agentId!;
    const effect = sim.one("agent.start", e => "agentId" in e.body.payload && e.body.payload.agentId === agentId);
    let calls = 0;
    session.startTurn = async input => {
      calls++;
      if (mode === "preflight") throw new TurnPreflightError("stopped during login, not sent");
      if (mode !== "success" || calls === 1) throw new TurnPreflightError("temporarily unavailable before turn/start", { retryAfterMs: mode === "deadline" ? 120_000 : 1000 });
      session.turns.push(input);
    };
    const controller = new AbortController();
    const result = sup.handlers()["agent.start"](effect as never, { attempt: 1, signal: controller.signal });
    const settled = result.then(value => ({ value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    if (mode === "stop") controller.abort();
    if (mode === "authorization") {
      const order = sim.get("workOrders", id);
      sim.state.applyEvent({ type: "work_order.updated", payload: { ...order, managed: { ...order.managed!, paused: true } } });
    }
    await vi.advanceTimersByTimeAsync(mode === "deadline" ? 60_000 : 5000);
    const outcome = await settled;
    if (mode === "success") {
      expect(outcome).toHaveProperty("value"); expect(calls).toBe(2); expect(session.turns).toHaveLength(1);
    } else {
      expect(outcome).toMatchObject({ error: { failureKind: "managed_not_sent" } });
      expect(calls).toBe(mode === "exhausted" ? 3 : 1); expect(session.turns).toHaveLength(0);
    }
    expect(t.submitted.filter(c => c.body.type === "work_order.control" && c.body.payload.action === "record_recovery_wait").length)
      .toBeLessThanOrEqual(4);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.turns).toHaveLength(mode === "success" ? 1 : 0);
  } finally { vi.useRealTimers(); t.sup.forget(t.agentId); rmSync(t.dataDir, { recursive: true, force: true }); }
});
