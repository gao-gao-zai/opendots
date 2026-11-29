// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 B 块：开发者指令改成中性写法（m2-spec 6.3、第 11 节第 12 项）。
// 你建的 Agent 和 Dot 派的用同一份；M1 留下的 Agent 恢复会话时照样重发（D-162），换成新的写法。
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AgentDriver, AgentSession, CommandOutcome, ManagedChild, OpenSessionInput, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { buildThreadResumeParams, buildThreadStartParams } from "@opendots/adapter-codex";
import { CoreSim } from "@opendots/core/testing";
import { AgentSupervisor, DEVELOPER_INSTRUCTIONS, SpawnRecorder } from "./supervisor.ts";
import { MemoryOutputFeed, resolvePaths } from "../runtime/basics.ts";
import type { ReadStore } from "../types.ts";

function fakeSession(): AgentSession {
  return {
    nativeThreadId: "thr-1",
    onEvent() {},
    onOutput() {},
    onExit() {},
    async startTurn() {},
    async steer() {
      return "steered" as const;
    },
    async interrupt() {},
    async respond() {},
    async close() {},
  };
}

function setup() {
  const sim = new CoreSim();
  const prj = sim.run("user", { type: "project.create", payload: { name: "p", rootPath: "/tmp/p", isGitRepo: true } }).result as { projectId: string; workspaceId: string };
  const dotId = (sim.run("user", { type: "dot.create", payload: { name: "d", workflowPolicy: "off", model: { provider: "faux", modelId: "m" }, projectIds: [prj.projectId] } }).result as { dotId: string }).dotId;
  sim.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce: "n", systemPrompt: "s", tools: [] } } });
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
    capabilities: {} as AgentDriver["capabilities"],
    async probe() {
      return { version: null, loggedIn: null, models: [], windowsSandbox: null, message: null };
    },
    async openSession(input) {
      opened.push(input);
      await recorder.spawn({ machine: { kind: "local" }, owner: { kind: "agent", id: input.agentId }, agentId: input.agentId, generation: input.generation, command: "codex", args: [], cwd: input.cwd, env: {} });
      return fakeSession();
    },
  };
  const dataDir = mkdtempSync(join(tmpdir(), "od-sup-b-"));
  const sink = {
    async submit(): Promise<CommandOutcome> {
      return { status: "accepted", commandId: "x", sequence: 1, result: null, duplicate: false };
    },
  };
  const sup = new AgentSupervisor(
    {
      drivers: { driverFor: () => driver, reload() {} },
      store: sim.state as unknown as ReadStore,
      sink,
      clock: { now: () => sim.now, nowMs: () => Date.parse(sim.now) },
      paths: resolvePaths(dataDir, join(dataDir, "..", `${basename(dataDir)}-master.key`)),
      output: new MemoryOutputFeed(),
      activity: { touch() {}, lastActivity: () => null },
      mcp: { url: () => "http://127.0.0.1:1/mcp", issueToken: () => "tok", revokeAgent() {} },
      processes: inner,
      denyRead: () => ["/secret"],
      agentEnv: (): Record<string, string> => ({}),
      headCommit: async () => "head1",
    },
    recorder,
  );
  return { sim, dotId, workspaceId: prj.workspaceId, sup, opened };
}

const ctx = () => ({ attempt: 1, signal: new AbortController().signal });

describe("开发者指令的中性写法（m2-spec 6.3）", () => {
  it("不预设有 Dot：任务由安排你工作的人交给你，需要别人决定的事", () => {
    expect(DEVELOPER_INSTRUCTIONS).toContain("任务由安排你工作的人（Dot 或用户）交给你");
    expect(DEVELOPER_INSTRUCTIONS).toContain("需要别人决定的事");
    expect(DEVELOPER_INSTRUCTIONS).not.toMatch(/编排者 Dot|Dot 派给你|需要 Dot 决定/);
    // M1 的硬性要求都还在：每轮交汇报、不自己提交合并推送。
    expect(DEVELOPER_INSTRUCTIONS).toContain("submit_report");
    expect(DEVELOPER_INSTRUCTIONS).toContain("git commit、git merge、git push");
  });

  it("你建的 Agent 开线程时用同一份", async () => {
    const { sim, workspaceId, sup, opened } = setup();
    const agentId = (sim.run("user", { type: "agent.create", payload: { workspaceId, title: "t", brief: "做事", preset: "workspace_write" } }).result as { agentId: string }).agentId;
    expect(sim.get("agents", agentId).dotId).toBeNull();
    await sup.handlers()["agent.start"](sim.one("agent.start") as never, ctx());
    expect(opened[0]!.developerInstructions).toBe(DEVELOPER_INSTRUCTIONS);
    expect(buildThreadStartParams(opened[0]!).developerInstructions).toBe(DEVELOPER_INSTRUCTIONS);
  });

  it("M1 留下的 Agent 恢复会话：thread/resume 照样重发开发者指令（D-162），换成新的写法", async () => {
    const { sim, dotId, workspaceId, sup, opened } = setup();
    const agentId = (sim.run("dot", { type: "agent.spawn", payload: { dotId, workspaceId, title: "t", brief: "做事", preset: "workspace_write" } }).result as { agentId: string }).agentId;
    // 上一代进程（M1 时开的线程）已经记下原生线程编号；这次是新的一代，恢复会话。
    sim.succeed(sim.one("agent.start"), { nativeThreadId: "thr-old", processId: "prc_old", headCommit: "c0" });
    expect(sim.get("agents", agentId).nativeThreadId).toBe("thr-old");
    sim.state.applyEvent({ type: "agent.updated", payload: { ...sim.get("agents", agentId), generation: 2 } });
    const eff = { body: { type: "agent.ensure_session", payload: { agentId, generation: 2, turn: { turnId: "agt_t2", text: "继续" } } } };
    const res = await sup.handlers()["agent.ensure_session"](eff as never, ctx());
    expect(res).toMatchObject({ nativeThreadId: "thr-1" });
    const input = opened.at(-1)!;
    expect(input.resume).toEqual({ nativeThreadId: "thr-old" });
    expect(input.developerInstructions).toBe(DEVELOPER_INSTRUCTIONS);
    const p = buildThreadResumeParams(input, input.resume!.nativeThreadId);
    expect(p.threadId).toBe("thr-old");
    expect(p.developerInstructions).toBe(DEVELOPER_INSTRUCTIONS);
  });
});
