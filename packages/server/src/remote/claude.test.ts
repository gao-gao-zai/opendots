// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的 Claude（m7-spec 8.2，A2）：起法按服务器的事实现算、检测经助手、装 SDK 的动作。
// 全用假的进程管理器和假会话，不起 ssh、不连网。
import { remoteRuntimeId, type AgentRuntime, type EffectRecord, type Machine, type MachineFacts, type ProcessManager } from "@opendots/contracts";
import { CLAUDE_SDK_PACKAGES, CLAUDE_TESTED_SDK_VERSION } from "@opendots/adapter-claude";
import { ConnectionClosedError, type Evt, RemoteOpError } from "@opendots/remote-helper/protocol";
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { EffectFatalError } from "../types.ts";
import { createInstallSdkHandler, omitBundledClaude, probeRemoteClaude, remoteClaudeExecutable, remoteClaudeLaunch, remoteSdkEntry, type InstallSdkSession } from "./claude.ts";
import { createRemoteAgentAccess } from "./codex.ts";
import { isMachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";
import { SAMPLE_HOME as HOME, sampleFacts } from "./test-fixtures.ts";

const MID = "mch_00000000-0000-7000-8000-000000000001";
const INST = "0123456789abcdef0123456789abcdef";
const HV = "e".repeat(64);
const SDK_DIR = `${HOME}/.opendots-remote/claude-sdk/0.3.326`;

function claudeRuntime(o: Partial<AgentRuntime> = {}): AgentRuntime {
  return fx.agentRuntime({
    id: remoteRuntimeId("claude", MID),
    kind: "claude",
    name: "Claude@gpu-1",
    source: "machine",
    launch: null,
    modelApi: null,
    claude: null,
    machineId: MID,
    remote: { executable: null, configDir: null, readUserSettings: true },
    ...o,
  });
}

const npmFact = { path: "/usr/local/bin/npm", version: "10.9.0" };
const machine = (o: { settings?: Record<string, unknown>; facts?: Partial<MachineFacts> } = {}): Machine =>
  fx.machine({ id: MID, name: "gpu-1", facts: sampleFacts({ claudeSdk: { version: "0.3.326", dir: SDK_DIR }, ...o.facts }), settings: o.settings ?? {} });

function session(o: { closed?: boolean } = {}): LocalMuxSession {
  return { isClosed: o.closed ?? false, hello: { helperVersion: HV } } as unknown as LocalMuxSession;
}

const noProcesses = { spawn: async () => Promise.reject(new Error("不该起")), terminate: async () => {} } as unknown as ProcessManager;

function deps(o: { m?: Machine | null; s?: LocalMuxSession | null; inst?: string | null } = {}) {
  return {
    processes: noProcesses,
    probeProcesses: noProcesses,
    machine: () => (o.m === undefined ? machine() : o.m),
    instanceId: () => (o.inst === undefined ? INST : o.inst),
    session: () => (o.s === undefined ? session() : o.s),
  };
}

describe("服务器上的 Claude 怎么起（8.2）", () => {
  it("node 是实例目录下的链接，runner 在 bin/<助手版本>/，SDK 是服务器装的；继承 ANTHROPIC_*、CLAUDE_CODE_*、设置里的名字，会话按联网加代理", () => {
    const l = remoteClaudeLaunch(claudeRuntime(), deps({ m: machine({ settings: { inheritEnv: ["CUDA_HOME"] } }) }), true);
    expect(l).toMatchObject({
      nodePath: `${HOME}/.opendots-remote/clients/${INST}/node`,
      runnerEntry: `${HOME}/.opendots-remote/bin/${HV}/claude-runner.mjs`,
      sdkEntry: `${SDK_DIR}/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`,
      executable: null,
      configDir: null,
      readUserSettings: true,
      machineName: "gpu-1",
    });
    expect(l.machine).toMatchObject({ kind: "remote", machineId: MID, claudeRunner: true });
    expect(l.inheritEnv.prefixes).toEqual(["ANTHROPIC_", "CLAUDE_CODE_"]);
    expect(l.inheritEnv.names).toEqual(expect.arrayContaining(["CUDA_HOME", "HTTPS_PROXY", "https_proxy", "NO_PROXY"]));
    // 检测不联网：不继承代理
    expect(remoteClaudeLaunch(claudeRuntime(), deps(), false).inheritEnv.names).toEqual([]);
    // 机器设置里填了代理：本机拼，不继承
    expect(remoteClaudeLaunch(claudeRuntime(), deps({ m: machine({ settings: { proxy: { https: "http://mine:3128" } } }) }), true).inheritEnv.names).toEqual([]);
  });

  it("条目的设置盖过探测到的：claude 路径、配置目录、读用户设置", () => {
    const rt = claudeRuntime({ remote: { executable: "/opt/claude", configDir: `${HOME}/.claude-work`, readUserSettings: false } });
    expect(remoteClaudeLaunch(rt, deps(), true)).toMatchObject({ executable: "/opt/claude", configDir: `${HOME}/.claude-work`, readUserSettings: false });
    const m = machine({ facts: { programs: { ...sampleFacts().programs, claude: { path: "/usr/bin/claude", version: "2.1.326" } } } });
    expect(remoteClaudeExecutable(m, claudeRuntime())).toBe("/usr/bin/claude");
    expect(remoteClaudeExecutable({ ...m, settings: { ...m.settings, paths: { claude: "/srv/claude" } } }, claudeRuntime())).toBe("/srv/claude");
    expect(remoteSdkEntry({ claudeSdk: null })).toBeNull();
  });

  it("没连着、没探测过、没实例编号：MachineUnavailableError（不算检测结果）", async () => {
    for (const d of [deps({ s: null }), deps({ s: session({ closed: true }) }), deps({ inst: null }), deps({ m: { ...machine(), facts: null } })]) {
      expect(() => remoteClaudeLaunch(claudeRuntime(), d, true)).toThrow();
      let err: unknown;
      try {
        remoteClaudeLaunch(claudeRuntime(), d, true);
      } catch (e) {
        err = e;
      }
      expect(isMachineUnavailableError(err)).toBe(true);
    }
    await expect(probeRemoteClaude(claudeRuntime(), deps({ s: null }))).rejects.toSatisfy(isMachineUnavailableError);
  });

  it("--omit=optional 只在服务器上的 claude ≥ 2.1.261 时加", () => {
    const withClaude = (version: string | null) => machine({ facts: { programs: { ...sampleFacts().programs, claude: { path: "/usr/bin/claude", version } } } });
    expect(omitBundledClaude(withClaude("2.1.326"))).toBe(true);
    expect(omitBundledClaude(withClaude("2.1.100"))).toBe(false);
    expect(omitBundledClaude(withClaude(null))).toBe(false);
    expect(omitBundledClaude(machine())).toBe(false);
  });

  it("服务器上的 Claude 进程的环境（本机拼的那部分）：只有服务器的事实和代理，不带本机的值", () => {
    const access = createRemoteAgentAccess({
      machine: () => machine(),
      runtime: () => null,
      instanceId: () => INST,
      session: () => null,
      forwardPort: () => null,
      mcpUrlFor: () => "",
    });
    const env = access.externalEnv!(MID, false);
    expect(env).toEqual({
      HOME,
      LANG: "C.UTF-8",
      PATH: "/usr/local/bin:/usr/bin:/bin",
      USER: "alice",
      LOGNAME: "alice",
      SHELL: "/bin/bash",
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
    });
  });
});

// ---------- 装 SDK ----------

function effect(): EffectRecord & { body: { type: "machine.install_sdk" } } {
  return { effectId: "eff_1", commandId: "cmd_1", body: { type: "machine.install_sdk", payload: { machineId: MID } } } as unknown as EffectRecord & { body: { type: "machine.install_sdk" } };
}

function sdkSession(reply: (op: string, params: Record<string, unknown>, emit: (e: Evt) => void) => Promise<unknown>, closed = false) {
  const listeners: ((e: Evt) => void)[] = [];
  const calls: { op: string; params: Record<string, unknown> }[] = [];
  const s: InstallSdkSession = {
    isClosed: closed,
    request: async (op, params) => {
      calls.push({ op, params: params as Record<string, unknown> });
      return reply(op, params as Record<string, unknown>, (e) => {
        for (const l of listeners) l(e);
      });
    },
    onEvent: (l) => {
      listeners.push(l);
      return () => listeners.splice(listeners.indexOf(l), 1);
    },
  };
  return { s, calls, listeners };
}

function installDeps(m: Machine | null, s: InstallSdkSession | null) {
  const submitted: { machineId: string; facts: MachineFacts }[] = [];
  const progress: string[] = [];
  return {
    submitted,
    progress,
    deps: {
      store: { get: ((_t: string, _id: string) => m) as never },
      session: () => s,
      submitFacts: async (machineId: string, facts: MachineFacts) => void submitted.push({ machineId, facts }),
      onProgress: (_m: string, line: string) => void progress.push(line),
      redact: (x: string) => x.replaceAll("s3cret", "***"),
      newInstallId: () => "sdk_test",
    },
  };
}

const ctx = () => ({ attempt: 1, signal: new AbortController().signal });

describe("machine.install_sdk（8.2）", () => {
  it("发 claude.installSdk：四个包、测过的版本、服务器上的 npm、npm 要的代理由助手填；进度打码后记下；装好把 SDK 并进事实提交", async () => {
    const m = machine({ facts: { claudeSdk: null, programs: { ...sampleFacts().programs, npm: npmFact } } });
    const { s, calls, listeners } = sdkSession(async (_op, p, emit) => {
      emit({ event: "claude.installSdk.progress", installId: p.installId as string, line: "fetch https://user:s3cret@registry" } as Evt);
      emit({ event: "claude.installSdk.progress", installId: "sdk_other", line: "别人的" } as Evt);
      return { dir: SDK_DIR, version: CLAUDE_TESTED_SDK_VERSION, entry: `${SDK_DIR}/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`, bundledClaude: true };
    });
    const t = installDeps(m, s);
    await expect(createInstallSdkHandler(t.deps)(effect(), ctx())).resolves.toEqual({});
    expect(calls).toHaveLength(1);
    expect(calls[0]!.op).toBe("claude.installSdk");
    expect(calls[0]!.params).toMatchObject({
      installId: "sdk_test",
      version: CLAUDE_TESTED_SDK_VERSION,
      packages: [...CLAUDE_SDK_PACKAGES],
      omitOptional: false,
      npm: "/usr/local/bin/npm",
      env: { HOME, PATH: "/usr/local/bin:/usr/bin:/bin", NO_PROXY: "127.0.0.1,localhost,::1" },
    });
    expect((calls[0]!.params.inherit as { names: string[] }).names).toEqual(expect.arrayContaining(["HTTPS_PROXY", "https_proxy"]));
    expect(t.progress).toEqual(["fetch https://user:***@registry"]);
    expect(listeners).toHaveLength(0);
    expect(t.submitted).toEqual([{ machineId: MID, facts: { ...m.facts, claudeSdk: { version: CLAUDE_TESTED_SDK_VERSION, dir: SDK_DIR } } }]);
  });

  it("没有 npm、没连着、没探测过、机器删了：直接失败，不发请求", async () => {
    const { s, calls } = sdkSession(async () => ({}));
    const h = (m: Machine | null, sess: InstallSdkSession | null = s) => createInstallSdkHandler(installDeps(m, sess).deps)(effect(), ctx());
    await expect(h(machine())).rejects.toThrow("找不到 npm");
    const withNpm = machine({ facts: { programs: { ...sampleFacts().programs, npm: npmFact } } });
    await expect(h(withNpm, null)).rejects.toThrow("没连着");
    await expect(h(withNpm, sdkSession(async () => ({}), true).s)).rejects.toThrow("没连着");
    await expect(h({ ...withNpm, facts: null })).rejects.toThrow("还没探测过");
    await expect(h(null)).rejects.toThrow("已经删了");
    expect(calls).toEqual([]);
  });

  it("助手报错、断线：不重试的失败，原因带错误码的说明（打码）", async () => {
    const m = machine({ facts: { programs: { ...sampleFacts().programs, npm: npmFact } } });
    const run = (err: Error) => createInstallSdkHandler(installDeps(m, sdkSession(async () => Promise.reject(err)).s).deps)(effect(), ctx());
    const e1 = await run(new RemoteOpError("npm_failed", "npm 退出码 1：token s3cret")).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(EffectFatalError);
    expect((e1 as Error).message).toContain("npm 没装成");
    expect((e1 as Error).message).not.toContain("s3cret");
    await expect(run(new RemoteOpError("sdk_install_busy", "x"))).rejects.toThrow("正在装");
    await expect(run(new ConnectionClosedError("closed"))).rejects.toThrow("连接断了");
  });
});
