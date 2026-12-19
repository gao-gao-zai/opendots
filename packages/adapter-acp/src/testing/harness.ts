// SPDX-License-Identifier: GPL-3.0-or-later
// adapter-acp 单元测试的公用部分：条目、开会话的参数、收集事件、等事件（不轮询、不 sleep）。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AgentRuntime, AgentSession, OpenSessionInput, OutputDelta } from "@opendots/contracts";
import { DEEPSEEK_HARNESS_RUNTIME_ID } from "@opendots/contracts";
import { createAcpDriver, type AcpDriverDeps } from "../driver.ts";
import type { ReportCheck } from "../report-check.ts";
import { FakeAcpAgent, FakeAcpProcesses, FakeAcpStore, type FakeAcpAgentOptions } from "./fake-agent.ts";

export function dshRuntime(over: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: DEEPSEEK_HARNESS_RUNTIME_ID,
    kind: "acp",
    name: "deepseek-harness",
    source: "builtin",
    enabled: true,
    accountId: "acc:acp:deepseek-harness",
    defaultModel: null,
    launch: {
      command: "/data/acp/dsh/0.2.2-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js",
      args: ["--profile", "acp"],
      env: {},
      secretEnv: {},
      registryId: null,
      registryVersion: null,
      levels: {},
    },
    modelApi: { upstreamUrl: "https://api.deepseek.com/anthropic", secretName: "deepseek", useProxy: true, extraPaths: ["/v1/files"] },
    claude: null,
    builtin: null,
    antigravity: null,
    machineId: null,
    remote: null,
    status: {
      state: "unknown",
      version: null,
      versionMessage: null,
      models: [],
      efforts: [],
      supportedLevels: [],
      capabilities: null,
      message: null,
      probedAt: null,
    },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
    ...over,
  };
}

export function genericRuntime(launch: Partial<NonNullable<AgentRuntime["launch"]>> = {}, over: Partial<AgentRuntime> = {}): AgentRuntime {
  const base = dshRuntime();
  return {
    ...base,
    id: "rt_0193f1c2-0000-7000-8000-000000000001",
    name: "fake-agent",
    source: "local",
    accountId: "acc:rt_0193f1c2-0000-7000-8000-000000000001",
    launch: { ...base.launch!, command: "/usr/local/bin/fake-acp", args: ["acp"], ...launch },
    modelApi: null,
    ...over,
  };
}

export function sessionInput(stateDir: string, over: Partial<OpenSessionInput> = {}): OpenSessionInput {
  return {
    agentId: "agt_test",
    generation: 1,
    cwd: "/work/repo",
    model: null,
    reasoningEffort: null,
    preset: "workspace_write",
    network: false,
    env: { PATH: "/usr/bin:/bin", HOME: "/home/someone", LANG: "C.UTF-8", TMPDIR: "/data/tmp/agt_test", NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" },
    denyRead: [],
    tmpDir: "/data/tmp/agt_test",
    developerInstructions: "交回汇报时调用 submit_report。",
    mcpServers: [{ name: "opendots", url: "http://127.0.0.1:4555/mcp", bearerToken: "tok-gen1" }],
    resume: null,
    stateDir,
    runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
    modelApi: { baseUrl: "http://127.0.0.1:4777/p/rt:acp:deepseek-harness", token: "proxy-token-1" },
    ...over,
  };
}

export async function tempDir(prefix = "acp-test-"): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** 收集一个会话的事件和输出；可以等某个事件出现。 */
export class Recorder {
  readonly events: AgentEvent[] = [];
  readonly seqs: number[] = [];
  readonly outputs: OutputDelta[] = [];
  readonly exits: { code: number | null; signal: string | null }[] = [];
  private waiters: { pred: (e: AgentEvent) => boolean; resolve: (e: AgentEvent) => void }[] = [];
  private exitWaiters: (() => void)[] = [];

  attach(s: AgentSession): this {
    s.onEvent((e, seq) => {
      this.events.push(e);
      this.seqs.push(seq);
      for (const w of Array.from(this.waiters)) {
        if (w.pred(e)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          w.resolve(e);
        }
      }
    });
    s.onOutput((d) => this.outputs.push(d));
    s.onExit((i) => {
      this.exits.push(i);
      for (const w of this.exitWaiters.splice(0)) w();
    });
    return this;
  }

  /** 等一个满足条件的事件（已经有了就立刻返回）。 */
  waitFor<T extends AgentEvent["type"]>(type: T, pred: (e: Extract<AgentEvent, { type: T }>) => boolean = () => true): Promise<Extract<AgentEvent, { type: T }>> {
    const p = (e: AgentEvent) => e.type === type && pred(e as Extract<AgentEvent, { type: T }>);
    const hit = this.events.find(p);
    if (hit) return Promise.resolve(hit as Extract<AgentEvent, { type: T }>);
    return new Promise((resolve) => this.waiters.push({ pred: p, resolve: resolve as (e: AgentEvent) => void }));
  }

  waitExit(): Promise<void> {
    if (this.exits.length) return Promise.resolve();
    return new Promise((r) => this.exitWaiters.push(r));
  }

  of<T extends AgentEvent["type"]>(type: T): Extract<AgentEvent, { type: T }>[] {
    return this.events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];
  }

  items(): Extract<AgentEvent, { type: "item.updated" }>["item"][] {
    return this.of("item.updated").map((e) => e.item);
  }

  /** 每个条目最后一次的样子。 */
  lastItems(): Map<string, Extract<AgentEvent, { type: "item.updated" }>["item"]> {
    const m = new Map<string, Extract<AgentEvent, { type: "item.updated" }>["item"]>();
    for (const it of this.items()) m.set(it.id, it);
    return m;
  }
}

export interface Harness {
  pm: FakeAcpProcesses;
  store: FakeAcpStore;
  driver: ReturnType<typeof createAcpDriver>;
  reportChecks: string[];
  /** 开会话过程中各步的先后（汇报服务检查、session/new 等）。 */
  log: string[];
  warnings: { msg: string; meta?: Record<string, unknown> }[];
}

export function harness(
  runtime: AgentRuntime,
  agentOpts: FakeAcpAgentOptions | ((i: number) => FakeAcpAgentOptions) = {},
  deps: Partial<AcpDriverDeps> & { report?: ReportCheck } = {},
): Harness {
  const store = new FakeAcpStore();
  const log: string[] = [];
  const reportChecks: string[] = [];
  const warnings: Harness["warnings"] = [];
  const pm = new FakeAcpProcesses((_spec, i) => {
    const o = typeof agentOpts === "function" ? agentOpts(i) : agentOpts;
    return new FakeAcpAgent({
      store,
      ...o,
      onMethod: (m) => {
        if (m === "session/new") log.push(m);
        o.onMethod?.(m);
      },
    });
  });
  const driver = createAcpDriver({
    processes: pm,
    runtime,
    nodePath: "/opt/opendots/node",
    logger: { warn: (msg, meta) => warnings.push({ msg, ...(meta ? { meta } : {}) }), debug: () => {} },
    checkReport: async (s) => {
      reportChecks.push(s.bearerToken);
      log.push("report-check");
      return deps.report ?? { ok: true };
    },
    ...deps,
  });
  return { pm, store, driver, reportChecks, log, warnings };
}
