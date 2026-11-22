// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type {
  AgentDriver,
  AgentEvent,
  AgentSession,
  Command,
  CommandOutcome,
  ManagedChild,
  OpenSessionInput,
  OutputDelta,
  ProcessManager,
  SpawnSpec,
} from "@opendots/contracts";
import { CoreSim } from "@opendots/core/testing";
import { CODEX_CAPABILITIES } from "@opendots/contracts";
import { AgentSupervisor, SpawnRecorder } from "./supervisor.ts";
import { MemoryOutputFeed, resolvePaths } from "../runtime/basics.ts";
import { agentTmpDir } from "../runtime/tmp.ts";
import { prepareHostEnvironment } from "./host-environment.ts";
import type { ReadStore } from "../types.ts";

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

function setup(host = false) {
  const sim = new CoreSim();
  const prj = sim.run("user", { type: "project.create", payload: { name: "p", rootPath: "/tmp/p", isGitRepo: true } }).result as { projectId: string; workspaceId: string };
  const dotId = (sim.run("user", { type: "dot.create", payload: { name: "d", model: { provider: "faux", modelId: "m" }, projectIds: [prj.projectId] } }).result as { dotId: string }).dotId;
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
      await recorder.spawn({ owner: { kind: "agent", id: input.agentId }, agentId: input.agentId, generation: input.generation, command: "codex", args: [], cwd: input.cwd, env: {} });
      return session;
    },
  };
  const dataDir = mkdtempSync(join(tmpdir(), "od-sup-"));
  const touched: string[] = [];
  const heads: string[] = [];
  const sup = new AgentSupervisor(
    {
      drivers: { driverFor: () => driver, reload() {} },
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
      headCommit: async (cwd) => { heads.push(cwd); return "head1"; },
      agentTmpDir: (id, preset) => agentTmpDir(join(dataDir, "tmp"), "linux", id, preset),
    },
    recorder,
  );
  return { sim, agentId, sup, session, submitted, submitWaiters, opened, touched, dataDir, heads };
}

describe("AgentSupervisor", () => {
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
    expect(statSync(tmp).mode & 0o777).toBe(0o700);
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

  it("进程不在时 agent.send 以 no_session 失败，不重试", async () => {
    const { sup } = setup();
    await expect(
      sup.handlers()["agent.send"]({ body: { type: "agent.send", payload: { agentId: "ag_x", turnId: "t", text: "hi", outboxIds: [] } } } as never, {
        attempt: 1,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ failureKind: "no_session" });
  });
});
