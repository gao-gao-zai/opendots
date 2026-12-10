// SPDX-License-Identifier: GPL-3.0-or-later
// 假 ACP 智能体接到进程管理器上：真的 adapter-acp、真的子进程，ACP 消息走内存里的假智能体。
// 这里用一个最小的进程管理器（直接 child_process）；场景测试里换成平台真的进程管理器。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentRuntime,
  DEEPSEEK_HARNESS_RUNTIME_ID,
  type AgentEvent,
  type AgentSession,
  type ManagedChild,
  type OpenSessionInput,
  type ProcessManager,
  type SpawnSpec,
} from "@opendots/contracts";
import { FakeAcp } from "./fake-acp.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fake-acp-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 最小的进程管理器：真的起进程，结束时等它退出。 */
function childProcesses(): ProcessManager & { specs: SpawnSpec[]; live: () => number } {
  const children = new Map<string, { cp: ChildProcess; exited: Promise<unknown> }>();
  const specs: SpawnSpec[] = [];
  let n = 0;
  return {
    specs,
    live: () => [...children.values()].filter((c) => c.cp.exitCode === null && c.cp.signalCode === null).length,
    async spawn(spec): Promise<ManagedChild> {
      specs.push(spec);
      const cp = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: "pipe" });
      cp.stdin!.on("error", () => {});
      const processId = `prc_${++n}`;
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) => cp.on("exit", (code, signal) => r({ code, signal })));
      children.set(processId, { cp, exited });
      return {
        processId,
        pid: cp.pid!,
        write: (d) => {
          if (cp.exitCode === null && cp.signalCode === null) cp.stdin!.write(d);
        },
        closeStdin: () => cp.stdin!.end(),
        onStdout: (l) => cp.stdout!.on("data", (c: Buffer) => l(c.toString("utf8"))),
        onStderr: (l) => cp.stderr!.on("data", (c: Buffer) => l(c.toString("utf8"))),
        exited,
      };
    },
    async terminate(processId) {
      const c = children.get(processId);
      if (!c) return;
      c.cp.kill("SIGTERM");
      await c.exited;
    },
  };
}

function dshRuntime(): AgentRuntime {
  return AgentRuntime.parse({
    id: DEEPSEEK_HARNESS_RUNTIME_ID,
    kind: "acp",
    name: "deepseek-harness",
    source: "builtin",
    enabled: true,
    accountId: "acc:acp:deepseek-harness",
    launch: { command: "/data/acp/deepseek-harness/0.2.2-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js", args: ["--profile", "acp"] },
    modelApi: { upstreamUrl: "https://api.deepseek.com/anthropic", secretName: "deepseek", useProxy: true },
    status: { state: "unknown" },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  });
}

function input(over: Partial<OpenSessionInput> = {}): OpenSessionInput {
  return {
    agentId: "agt_1",
    generation: 1,
    cwd: dir,
    model: null,
    reasoningEffort: null,
    preset: "workspace_write",
    network: false,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    denyRead: [],
    developerInstructions: "交回汇报时调用 submit_report。",
    mcpServers: [{ name: "opendots", url: "http://127.0.0.1:1/mcp", bearerToken: "tok-gen1" }],
    resume: null,
    runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
    stateDir: join(dir, "agents", "agt_1"),
    modelApi: { baseUrl: "http://127.0.0.1:2/p/rt:acp:deepseek-harness", token: "proxy-token" },
    ...over,
  };
}

function waitEvent<T extends AgentEvent["type"]>(s: AgentSession, type: T): Promise<Extract<AgentEvent, { type: T }>> {
  return new Promise((resolve) => s.onEvent((e) => e.type === type && resolve(e as Extract<AgentEvent, { type: T }>)));
}

describe("FakeAcp", () => {
  it("真的 adapter 经进程管理器起一个真子进程，ACP 走内存里的假智能体；关会话时子进程跟着退出", async () => {
    const pm = childProcesses();
    const fake = new FakeAcp({
      agent: { prompt: async (t) => (await t.chunk(`收到：${t.text}`, "m1"), "end_turn") },
      driverDeps: { checkReport: async () => ({ ok: true }) },
    });
    const driver = fake.factory(pm, dshRuntime());
    expect(driver.kind).toBe("acp");
    const s = await driver.openSession(input());
    // 进程管理器起的是睡觉的 node；adapter 原本的命令、环境变量记在 FakeAcp 里。
    expect(pm.specs[0]!.command).toBe(process.execPath);
    expect(pm.specs[0]!.args[0]).toBe("-e");
    const p = fake.process("agt_1")!;
    expect(p.spec.args.slice(0, 3)).toEqual(["/data/acp/deepseek-harness/0.2.2-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js", "--profile", "acp"]);
    expect(p.spec.env.DSH_PERMISSION_MODE).toBe("workspace-write");
    expect(p.spec.env.TMPDIR).toBeUndefined();
    expect(fake.reportServer("agt_1")).toEqual({ url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer tok-gen1" } });

    const done = waitEvent(s, "turn.terminal");
    await s.startTurn({ turnId: "trn_1", text: "你好" });
    expect(await done).toMatchObject({ turnId: "trn_1", status: "completed" });
    expect(p.agent.prompts.map((x) => x.text)).toEqual(["你好"]);

    const exit = new Promise((r) => s.onExit(r));
    await s.close();
    expect(await exit).toEqual({ code: 0, signal: null });
    expect(pm.live()).toBe(0);
    expect(fake.errors).toEqual([]);
  });

  it("crash：子进程以退出码 1 退出，adapter 收到退出；换代后 resume 找得到上一代的会话", async () => {
    const pm = childProcesses();
    const fake = new FakeAcp({ driverDeps: { checkReport: async () => ({ ok: true }) } });
    const driver = fake.factory(pm, dshRuntime());
    const s1 = await driver.openSession(input());
    const exit = new Promise((r) => s1.onExit(r));
    fake.crash("agt_1");
    expect(await exit).toEqual({ code: 1, signal: null });

    const next = fake.waitProcess("agt_1", 1);
    const s2 = await driver.openSession(input({ generation: 2, resume: { nativeThreadId: s1.nativeThreadId } }));
    expect(s2.nativeThreadId).toBe(s1.nativeThreadId);
    expect((await next).agent.resumes).toHaveLength(1);
    // close 只发关闭协议并关 stdin；等真子进程退出后，Windows 才能删除它仍占用的 launch 工作目录。
    const nextExit = new Promise((resolve) => s2.onExit(resolve));
    await s2.close();
    expect(await nextExit).toEqual({ code: 0, signal: null });
    expect(pm.live()).toBe(0);
  });

  it("terminate 经内层进程管理器结束真子进程", async () => {
    const pm = childProcesses();
    const fake = new FakeAcp({ driverDeps: { checkReport: async () => ({ ok: true }) } });
    const wrapped = fake.wrap(pm, dshRuntime());
    const child = await wrapped.spawn({ machine: { kind: "local" }, owner: { kind: "agent", id: "agt_9" }, agentId: "agt_9", generation: 1, command: "dsh", args: [], cwd: dir, env: {} });
    await wrapped.terminate(child.processId, "stop");
    expect(await child.exited).toEqual({ code: null, signal: "SIGTERM" });
    expect(fake.terminated).toEqual([{ processId: child.processId, reason: "stop" }]);
    expect(fake.process("agt_9")!.child.isExited).toBe(true);
  });

  it("检测也用假进程：dsh 的版本和模型列表", async () => {
    const fake = new FakeAcp();
    const r = await fake.probeRuntime({ runtime: dshRuntime(), tmpRoot: dir });
    expect(r).toMatchObject({ state: "ready", version: "0.2.2-rc.1", models: ["DeepSeek-V4-Flash", "DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro"] });
  });
});
