// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 ACP 智能体（m4-spec 13.3）：场景测试里让真的 adapter-acp 跑在进程管理器上。
// 进程管理器照样起一个真的子进程（一个什么都不做的 node：标准输入关了就退出，读到 crash 以退出码 1 退出），
// 进程登记、停止、残留清理走的都是真代码；ACP 的标准输入输出接到内存里的假智能体（SDK 的 agent 端写的）。
// 汇报照样走真实的 MCP 服务：令牌取 adapter 在 session/new（或 resume、load）里交给智能体的那一份。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createAcpDriver, probeAcpRuntime, type AcpDriverDeps, type RuntimeProbeOutcome } from "@opendots/adapter-acp";
import { FakeAcpAgent, FakeAcpChild, FakeAcpStore, fakeProbeSpawn, type FakeAcpAgentOptions, type FakeTurn } from "@opendots/adapter-acp/testing";
import type { AgentDriver, AgentRuntime, ManagedChild, ProcessManager, Report, SpawnSpec, TerminateReason } from "@opendots/contracts";
import { FAKE_CHILD_PARENT_WATCH } from "./fake-child.ts";

export { FakeAcpAgent, FakeAcpStore, type FakeAcpAgentOptions, type FakeTurn } from "@opendots/adapter-acp/testing";

/** 子进程：标准输入关了就退出（像真的智能体）；读到 crash 以退出码 1 退出；否则一直睡；测试进程没了就自己退出（fake-child.ts）。 */
const CHILD_SRC = `process.stdin.on("data", (d) => { if (String(d).includes("crash")) process.exit(1); }); process.stdin.on("end", () => process.exit(0)); ${FAKE_CHILD_PARENT_WATCH}`;

export interface FakeAcpSpawnContext {
  runtime: AgentRuntime;
  /** adapter 原本要起的命令（替换成睡觉的 node 之前）。 */
  spec: SpawnSpec;
  /** 这是第几个进程（从 0 数）。 */
  index: number;
}

export interface FakeAcpOptions {
  /** 每起一个智能体进程调一次，给出这个进程里假智能体的选项（脚本、能力、协议版本……）。store 不用给，所有进程共用一个。 */
  agent?: FakeAcpAgentOptions | ((ctx: FakeAcpSpawnContext) => FakeAcpAgentOptions);
  /** 检测用的假进程：`--version` 打印的版本（dsh），和检测时的假智能体。 */
  probe?: { version?: string | null; agent?: FakeAcpAgentOptions };
  /** 检测用的临时目录根；不给用系统临时目录（检测完会删掉自己建的子目录）。 */
  tmpRoot?: string;
  /** 真子进程执行的命令；默认 node 睡觉。 */
  childCommand?: { command: string; args: string[] };
  /** 其他传给 createAcpDriver 的选项（超时、日志……）。 */
  driverDeps?: Partial<Omit<AcpDriverDeps, "processes" | "runtime">>;
}

export interface FakeAcpProcess {
  index: number;
  runtimeId: string;
  /** adapter 原本要起的命令、参数、环境变量和目录。 */
  spec: SpawnSpec;
  agent: FakeAcpAgent;
  /** 内存里接 ACP 标准输入输出的那一端。 */
  child: FakeAcpChild;
  /** 进程管理器起的真子进程。 */
  real: ManagedChild;
}

/**
 * 场景测试用：`createDrivers: { acp: fake.factory }`。每个条目一个真的 adapter-acp 驱动，
 * 进程经场景的进程管理器起（命令换成睡觉的 node），ACP 消息走内存里的假智能体。
 */
export class FakeAcp {
  readonly options: FakeAcpOptions;
  /** 所有进程共用的会话存储：换代后 resume、load 能找到上一代的会话。 */
  readonly store = new FakeAcpStore();
  readonly processes: FakeAcpProcess[] = [];
  readonly terminated: { processId: string; reason: TerminateReason }[] = [];
  private readonly waiters: { agentId: string; after: number; resolve: (p: FakeAcpProcess) => void }[] = [];

  constructor(options: FakeAcpOptions = {}) {
    this.options = options;
  }

  /** 给 Scenario / createOpenDots 的 createDrivers.acp。 */
  readonly factory = (processes: ProcessManager, runtime: AgentRuntime): AgentDriver =>
    createAcpDriver({
      ...this.options.driverDeps,
      processes: this.wrap(processes, runtime),
      runtime,
      probeSpawn: this.probeSpawn(),
      ...(this.options.tmpRoot ? { tmpRoot: this.options.tmpRoot } : {}),
    });

  /** 检测一个条目（给后台接线的 probeAcpRuntime 用）：检测进程也是假的，不起真程序。 */
  readonly probeRuntime = (deps: { runtime: AgentRuntime; tmpRoot: string }): Promise<RuntimeProbeOutcome> =>
    probeAcpRuntime({ ...this.options.driverDeps, ...deps, probeSpawn: this.probeSpawn() });

  private probeSpawn() {
    const p = this.options.probe ?? {};
    const agentOpts = p.agent ?? {};
    return fakeProbeSpawn({ ...(p.version !== undefined ? { version: p.version } : {}), makeAgent: () => new FakeAcpAgent({ ...agentOpts }) });
  }

  private agentOptions(ctx: FakeAcpSpawnContext): FakeAcpAgentOptions {
    const o = this.options.agent;
    const base = typeof o === "function" ? o(ctx) : (o ?? {});
    return { ...base, store: this.store };
  }

  /** 包一层进程管理器：真的起一个睡觉的子进程，ACP 的读写接到内存里的假智能体。 */
  wrap(inner: ProcessManager, runtime: AgentRuntime): ProcessManager {
    return {
      spawn: async (spec) => {
        const cmd = this.options.childCommand ?? { command: process.execPath, args: ["-e", CHILD_SRC] };
        const real = await inner.spawn({ ...spec, command: cmd.command, args: cmd.args });
        const index = this.processes.length;
        const child = new FakeAcpChild({ processId: real.processId, pid: real.pid, exitOnStdinClose: false });
        // 真子进程退出（被结束、崩溃、标准输入关了）时，内存这一端跟着断开。先于 adapter 的监听登记。
        void real.exited.then((i) => child.exit(i.code, i.signal));
        const agent = new FakeAcpAgent(this.agentOptions({ runtime, spec, index })).attach(child);
        const proc: FakeAcpProcess = { index, runtimeId: runtime.id, spec, agent, child, real };
        this.processes.push(proc);
        for (const w of this.waiters.splice(0)) {
          if (w.agentId === spec.agentId && index >= w.after) w.resolve(proc);
          else this.waiters.push(w);
        }
        const wrapped: ManagedChild = {
          processId: real.processId,
          pid: real.pid,
          write: (data) => child.write(data),
          closeStdin: () => {
            child.closeStdin();
            real.closeStdin();
          },
          onStdout: (l) => child.onStdout(l),
          onStderr: (l) => {
            child.onStderr(l);
            real.onStderr(l);
          },
          exited: real.exited,
        };
        return wrapped;
      },
      terminate: async (processId, reason) => {
        this.terminated.push({ processId, reason });
        await inner.terminate(processId, reason);
      },
    };
  }

  /** 这个 Agent 最近一代的进程。 */
  process(agentId: string): FakeAcpProcess | null {
    for (let i = this.processes.length - 1; i >= 0; i--) if (this.processes[i]!.spec.agentId === agentId) return this.processes[i]!;
    return null;
  }

  agent(agentId: string): FakeAcpAgent | null {
    return this.process(agentId)?.agent ?? null;
  }

  /** 等这个 Agent 起进程（不轮询）。after：只要第几个进程之后起的（等换代用，默认已有的也算）。 */
  waitProcess(agentId: string, after = 0): Promise<FakeAcpProcess> {
    for (let i = this.processes.length - 1; i >= after; i--) if (this.processes[i]!.spec.agentId === agentId) return Promise.resolve(this.processes[i]!);
    return new Promise((resolve) => this.waiters.push({ agentId, after, resolve }));
  }

  /** 等这个 Agent 当前进程的下一个（或第 n 个）prompt。 */
  async waitTurn(agentId: string, index?: number): Promise<FakeTurn> {
    const p = await this.waitProcess(agentId);
    return p.agent.waitTurn(index);
  }

  /** 让这个 Agent 的进程意外退出（退出码 1）。 */
  crash(agentId: string): void {
    const p = this.process(agentId);
    if (!p) throw new Error(`${agentId} 没有起过进程`);
    p.real.write("crash\n");
  }

  /** 所有假智能体脚本里抛出的非 JSON-RPC 错误（场景结束时应为空）。 */
  get errors(): unknown[] {
    return this.processes.flatMap((p) => p.agent.errors);
  }

  /** 这个 Agent 当前会话拿到的汇报服务（地址和请求头）。 */
  reportServer(agentId: string): { url: string; headers: Record<string, string> } | null {
    const a = this.agent(agentId);
    if (!a) return null;
    const servers = [...a.newSessions, ...a.resumes, ...a.loads].at(-1)?.mcpServers ?? [];
    for (const s of servers) {
      if ("type" in s && s.type === "http") return { url: s.url, headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])) };
    }
    return null;
  }

  /** 通过真实的 MCP 服务交回汇报（4.7），用 adapter 给这一代的令牌。 */
  async submitReport(agentId: string, report: Partial<Report> & Pick<Report, "summary">): Promise<string> {
    const server = this.reportServer(agentId);
    if (!server) throw new Error(`${agentId} 的会话里没有汇报服务`);
    const client = new Client({ name: "fake-acp", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } });
    await client.connect(transport);
    try {
      const res = await client.callTool({ name: "submit_report", arguments: { status: "done", changes: "", openIssues: "", decisionsNeeded: "", ...report } });
      const content = (res.content as { type: string; text?: string }[] | undefined) ?? [];
      if (res.isError) throw new Error(content.map((c) => c.text ?? "").join("\n"));
      return content.map((c) => c.text ?? "").join("\n");
    } finally {
      await client.close().catch(() => {});
    }
  }
}
