// SPDX-License-Identifier: GPL-3.0-or-later
// A2 复核第 2、7 条（m7-spec 8.2、8.4）：服务器上的 Claude 走完整条路——监工 → 远端 Claude 驱动 → 进程管理器 → RemoteProcessManager
// → 假远端上的真助手 → 服务器上的 runner（换成一个假的 runner 脚本，随助手传过去、助手核对哈希后起；它把自己的 argv、环境和
// stdin 收到的每一行记进假远端 home 里的文件）。核对：本机 process.env 和密钥库里的 ANTHROPIC_*、*_API_KEY 既不在 proc.spawn 里
// （runner 的命令、参数、环境），也不在 session.open、probe 的 env 里；runner 拿到的 ANTHROPIC_API_KEY 是助手从服务器登录环境填的。
// 以后哪条路把本机密钥放进了会话的 env（比如 externalEnv 回退到本机的环境），绊线在发 session.open 之前拦下，runner 不起。
// 不起 claude、不装 SDK、不调模型；ssh 是假 ssh。
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as posix from "node:path/posix";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLAUDE_CAPABILITIES, CLAUDE_TESTED_SDK_VERSION, RUNNER_FEATURES, RUNNER_PROTOCOL_VERSION } from "@opendots/adapter-claude";
import { remoteRuntimeId, type Agent, type AgentRuntime, type Command, type CommandOutcome, type ProcessManager, type SpawnSpec } from "@opendots/contracts";
import { AgentSupervisor, SpawnRecorder } from "../../server/src/agents/supervisor.ts";
import { createRemoteClaudeDriver, probeRemoteClaude, type RemoteClaudeDeps } from "../../server/src/remote/claude.ts";
import { createRemoteAgentAccess } from "../../server/src/remote/codex.ts";
import { createRemoteAgentDirs } from "../../server/src/remote/dirs.ts";
import { LocalSecretInRemoteSpawnError } from "../../server/src/remote/tripwire.ts";
import { MemoryOutputFeed, resolvePaths } from "../../server/src/runtime/basics.ts";
import { RuntimeDriverRegistry } from "../../server/src/runtimes/registry.ts";
import type { ReadStore } from "../../server/src/types.ts";
import { FAKE_REMOTE_MARKER, realFs } from "../src/index.ts";
import { p1World, type P1World } from "./m7-p1-world.ts";

const hex = () => randomBytes(12).toString("hex");
/** 本机进程环境里的密钥（不在密钥库里）、本机密钥库里的密钥、服务器登录环境里的密钥。 */
const LOCAL_ENV_KEY = `sk-ant-localenv-${hex()}`;
const VAULT_KEY = `sk-ant-vault-${hex()}`;
const VAULT_OPENAI = `sk-openai-vault-${hex()}`;
const SERVER_KEY = `sk-ant-server-${hex()}`;
const RECORD = "fake-runner.jsonl";

/** 假的 claude-runner.mjs：说 runner 协议的最少几句，argv、环境、stdin 的每一行都记下来。 */
function fakeRunner(home: string): Buffer {
  const init = { protocolVersion: RUNNER_PROTOCOL_VERSION, features: [...RUNNER_FEATURES], runnerVersion: "fake", sdkVersion: CLAUDE_TESTED_SDK_VERSION, cliVersion: "2.1.326" };
  const probe = { models: [], apiKeySource: "ANTHROPIC_API_KEY", tokenSource: null, authenticated: true, message: null };
  return Buffer.from(`import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const REC = ${JSON.stringify(posix.join(home, RECORD))};
const rec = (o) => appendFileSync(REC, JSON.stringify(o) + "\\n");
rec({ kind: "start", pid: process.pid, argv: process.argv.slice(1), env: process.env });
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  rec({ kind: "in", pid: process.pid, line });
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  const result = m.method === "initialize" ? ${JSON.stringify(init)} : m.method === "session.open" ? { nativeThreadId: "thr-fake" } : m.method === "probe" ? ${JSON.stringify(probe)} : null;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});
rl.on("close", () => process.exit(0));
`);
}

interface Rec {
  kind: "start" | "in";
  pid: number;
  argv?: string[];
  env?: Record<string, string>;
  line?: string;
}

describe.skipIf(process.platform !== "linux")("服务器上的 Claude：本机密钥不出本机（A2 复核第 2、7 条）", () => {
  let w: P1World;
  let dataDir: string;
  const saved = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  const vault = [
    { name: "anthropic", value: VAULT_KEY },
    { name: "openai", value: VAULT_OPENAI },
  ];
  const tripped: unknown[] = [];

  beforeAll(async () => {
    // 本机后台服务的进程环境里有密钥（用户在本机 shell 里 export 过）；密钥库里另有两个
    process.env.ANTHROPIC_API_KEY = LOCAL_ENV_KEY;
    process.env.OPENAI_API_KEY = VAULT_OPENAI;
    w = await p1World({ runner: fakeRunner, remoteEnv: { ANTHROPIC_API_KEY: SERVER_KEY }, localSecrets: () => vault });
    dataDir = realFs().mkdtempSync(join(tmpdir(), "odr-a2-sup-"));
    await w.connect();
    const { s, m } = w;
    // 服务器上装好了 SDK（runner 是假的，不真去读它）
    const mach = s.get("machines", m);
    const sdkDir = posix.join(w.remote.home, ".opendots-remote", "claude-sdk", CLAUDE_TESTED_SDK_VERSION);
    s.state.applyEvent({ type: "machine.updated", payload: { ...mach, facts: { ...mach.facts!, claudeSdk: { version: CLAUDE_TESTED_SDK_VERSION, dir: sdkDir } } } });
    const id = remoteRuntimeId("claude", m);
    const rt = s.state.get("agentRuntimes", id) as AgentRuntime;
    expect(rt).toMatchObject({ kind: "claude", machineId: m, remote: { readUserSettings: false } });
    s.state.applyEvent({ type: "runtime.updated", payload: { ...rt, status: { ...rt.status, state: "ready", version: "fixture", capabilities: CLAUDE_CAPABILITIES } } });
  }, 120_000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await w?.dispose();
    if (dataDir) realFs().rmSync(dataDir, { recursive: true, force: true });
  });

  function records(): Rec[] {
    const f = posix.join(w.remote.home, RECORD);
    if (!realFs().existsSync(f)) return [];
    return realFs()
      .readFileSync(f, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Rec);
  }

  /** 照 app.ts 接：监工、远端 Claude 驱动、SpawnRecorder → 进程管理器 → RemoteProcessManager → 真助手。 */
  function stack(o: { leakIntoEnv?: boolean } = {}) {
    const { s, m } = w;
    const session = (id: string) => w.reg.get(id)?.current ?? null;
    // 假远端按这个标记收尾时找进程（照 p1World.spawnProcess）
    const marked: ProcessManager = {
      spawn: (spec: SpawnSpec) => w.pm.spawn({ ...spec, env: { ...spec.env, [FAKE_REMOTE_MARKER]: w.remote.id } }),
      terminate: (id, reason) => w.pm.terminate(id, reason),
    };
    const recorder = new SpawnRecorder(marked);
    const claudeDeps: RemoteClaudeDeps = {
      processes: recorder,
      probeProcesses: marked,
      machine: (id) => s.state.get("machines", id),
      instanceId: () => w.reg.instanceId(),
      session,
      logger: { warn() {}, error: (_msg, meta) => void tripped.push(meta) },
      localSecrets: () => vault,
    };
    const access = createRemoteAgentAccess({
      machine: (id) => s.state.get("machines", id),
      runtime: (id) => s.state.get("agentRuntimes", id),
      instanceId: () => w.reg.instanceId(),
      session,
      forwardPort: () => 41234,
      mcpUrlFor: (_m, port) => `http://127.0.0.1:${port}/mcp`,
    });
    // 模拟以后的回归：外部环境回退到了本机的环境（带着本机密钥库里的值）
    const remoteAgents = o.leakIntoEnv ? { ...access, externalEnv: (id: string, n: boolean) => ({ ...access.externalEnv!(id, n), ANTHROPIC_API_KEY: VAULT_KEY }) } : access;
    const notLocal = (): never => {
      throw new Error("服务器上的 Agent 不该用本机的这一项");
    };
    const drivers = new RuntimeDriverRegistry({
      codex: { kind: "codex", capabilities: CLAUDE_CAPABILITIES, probe: notLocal, openSession: notLocal },
      runtime: (id) => s.state.get("agentRuntimes", id),
      build: notLocal,
      buildRemote: (rt) => createRemoteClaudeDriver(rt, claudeDeps),
    });
    const sup = new AgentSupervisor(
      {
        drivers,
        external: {
          // 本机的环境（照 app.ts 的 externalAgentEnv）：服务器上的 Agent 不该用到
          env: () => ({ PATH: "/usr/bin", ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "" }),
          tmpDir: (id) => join(dataDir, "tmp", id),
          stateDir: (id) => join(dataDir, "agents", id),
          modelApi: { baseUrl: () => "http://127.0.0.1:1/p", issue: () => "tok", revokeGeneration() {}, revokeAgent() {} },
          secret: () => VAULT_KEY,
        },
        store: s.state as unknown as ReadStore,
        sink: { submit: async (cmd: Command): Promise<CommandOutcome> => ({ status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false }) },
        clock: { now: () => s.now, nowMs: () => Date.parse(s.now) },
        paths: resolvePaths(dataDir, join(dataDir, "..", "odr-a2-sup.key")),
        output: new MemoryOutputFeed(),
        activity: { touch() {}, lastActivity: () => null },
        mcp: { url: () => "http://127.0.0.1:1/mcp", issueToken: () => "odt_mcp", revokeAgent() {} },
        processes: marked,
        denyRead: () => [],
        agentEnv: () => ({ ANTHROPIC_API_KEY: LOCAL_ENV_KEY }),
        agentTmpDir: () => null,
        remoteDirs: createRemoteAgentDirs({ home: () => w.remote.home, instanceId: () => w.reg.instanceId(), session }),
        remoteAgents,
        headCommit: async () => "head1",
      },
      recorder,
    );
    return { sup, claudeDeps, rt: s.state.get("agentRuntimes", remoteRuntimeId("claude", m)) as AgentRuntime };
  }

  function claudeAgent(): string {
    const { s } = w;
    const agentId = w.spawnAgent("read_only");
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", agentId), runtimeId: remoteRuntimeId("claude", w.m), driver: "claude", stateDir: null } as Agent });
    return agentId;
  }

  function startEffect(agentId: string) {
    return w.s.one("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
  }

  function assertNoLocalKeys(text: string): void {
    for (const k of [LOCAL_ENV_KEY, VAULT_KEY, VAULT_OPENAI]) expect(text).not.toContain(k);
  }

  it("开会话：runner 的命令、参数、环境（proc.spawn）和 session.open 的 env 里都没有本机的密钥；ANTHROPIC_API_KEY 是服务器登录环境的", async () => {
    const t = stack();
    const agentId = claudeAgent();
    const res = (await t.sup.handlers()["agent.start"](startEffect(agentId) as never, { attempt: 1, signal: new AbortController().signal } as never)) as { processId: string; nativeThreadId: string };
    expect(res.nativeThreadId).toBe("thr-fake");
    const recs = records();
    const start = recs.find((r) => r.kind === "start")!;
    expect(start).toBeDefined();
    // 起的是服务器上的 runner：实例目录下的 node、bin/<助手版本>/claude-runner.mjs、服务器装的 SDK
    expect(start.argv![0]).toBe(posix.join(w.remote.home, ".opendots-remote", "bin", w.reg.get(w.m)!.current!.hello.helperVersion, "claude-runner.mjs"));
    expect(start.argv![2]).toContain(`/claude-sdk/${CLAUDE_TESTED_SDK_VERSION}/`);
    // runner 的环境：本机的一个都没有，ANTHROPIC_API_KEY 是助手从登录环境填的
    expect(start.env!.ANTHROPIC_API_KEY).toBe(SERVER_KEY);
    expect(start.env!.OPENAI_API_KEY).toBeUndefined();
    const lines = recs.filter((r) => r.pid === start.pid && r.kind === "in").map((r) => JSON.parse(r.line!) as { method?: string; params?: Record<string, unknown> });
    const open = lines.find((l) => l.method === "session.open")!;
    expect(open).toBeDefined();
    const env = open.params!.env as Record<string, string>;
    expect(Object.keys(env).filter((k) => k.startsWith("ANTHROPIC_") || k.endsWith("_API_KEY"))).toEqual([]);
    expect(env.HOME).toBe(w.s.get("machines", w.m).facts!.home);
    // 服务器上的用户设置默认不读（A2 复核第 3 条）
    expect(open.params!.remote).toMatchObject({ readUserSettings: false, inheritEnv: { prefixes: ["ANTHROPIC_", "CLAUDE_CODE_"] } });
    // 整份记录（argv、runner 的全部环境、stdin 收到的每一行）里都没有本机的密钥
    assertNoLocalKeys(realFs().readFileSync(posix.join(w.remote.home, RECORD), "utf8"));
    expect(tripped).toEqual([]);
    await w.pm.terminate(res.processId, "stop");
  }, 90_000);

  it("检测：probe 的 env、runner 的环境里也没有本机的密钥", async () => {
    const t = stack();
    const before = records().length;
    const o = await probeRemoteClaude(t.rt, t.claudeDeps);
    expect(o.state).toBe("ready");
    const recs = records().slice(before);
    const start = recs.find((r) => r.kind === "start")!;
    expect(start.env!.ANTHROPIC_API_KEY).toBe(SERVER_KEY);
    const probe = recs
      .filter((r) => r.kind === "in" && r.pid === start.pid)
      .map((r) => JSON.parse(r.line!) as { method?: string; params?: { env?: Record<string, string> } })
      .find((l) => l.method === "probe")!;
    expect(probe.params!.env!.TMPDIR).toContain("/.opendots-remote/clients/");
    assertNoLocalKeys(JSON.stringify(recs));
  }, 90_000);

  it("本机密钥混进了会话的 env（以后的回归）：发 session.open 之前拦下，runner 不起，日志只记名字", async () => {
    const t = stack({ leakIntoEnv: true });
    const agentId = claudeAgent();
    const before = records().length;
    const err = await t.sup.handlers()["agent.start"](startEffect(agentId) as never, { attempt: 1, signal: new AbortController().signal } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalSecretInRemoteSpawnError);
    expect((err as Error).message).toContain("session.open 的环境变量 ANTHROPIC_API_KEY");
    expect((err as Error).message).not.toContain(VAULT_KEY);
    // runnerProcessEnv 会把它从 proc.spawn 里去掉，只靠 RemoteProcessManager 那一道拦不住；现在连 runner 都没起
    expect(records().length).toBe(before);
    expect(tripped).toEqual([{ machineId: w.m, secrets: ["anthropic"] }]);
  }, 90_000);
});
