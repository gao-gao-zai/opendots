// SPDX-License-Identifier: GPL-3.0-or-later
// P1 的端到端测试台（m7-spec 3.2、4.4、4.6）：core 用 CoreSim（真的决策函数、内存读模型），连接管理是正式的 MachineRegistry，
// 进程管理器是正式的 createProcessManager + RemoteProcessManager，服务器是 T1 的假远端（假 ssh、临时 home、真助手）。
// 命令总线直接交给 CoreSim，读模型也是它的，所以 machine.link、machine.cleaned、process.* 都走 K4 的真处理。
import { join } from "node:path";
import * as posix from "node:path/posix";
import { tmpdir } from "node:os";
import {
  CODEX_CAPABILITIES,
  remoteRuntimeId,
  type AgentRuntime,
  type Command,
  type CommandBodyInput,
  type CommandOutcome,
  type ManagedChild,
  type AgentPreset,
  type SpawnSpec,
} from "@opendots/contracts";
import { builtinRuntime } from "@opendots/core";
import { randomInt } from "node:crypto";
import { CoreSim } from "@opendots/core/testing";
import { createProcessManager } from "../../server/src/process/manager.ts";
import type { Backend } from "../../server/src/process/backend.ts";
import type { IngressHandler } from "../../server/src/remote/ingress.ts";
import { MachineRegistry } from "../../server/src/remote/registry.ts";
import { RemoteProcessManager } from "../../server/src/remote/backend.ts";
import { probeRemoteProjectDir } from "../../server/src/runtime/workspace-io.ts";
import { ensureHelperBundle, FAKE_REMOTE_MARKER, type FakeRemote, type HelperBundle, realFs, type RemoteTestHost, startFakeRemote } from "../src/index.ts";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function until(cond: () => boolean, timeoutMs = 20_000, what = "条件"): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`等太久：${what}`);
    await sleep(20);
  }
}

/** 本机的后端一碰就抛错：远端的进程不许走到这里（12.4 第 3 条）。 */
export const forbiddenBackend: Backend = {
  strategy: async () => {
    throw new Error("本机后端被碰了");
  },
  launch: () => {
    throw new Error("本机后端被碰了");
  },
  cleanupRecord: async () => {
    throw new Error("本机后端被碰了");
  },
} as unknown as Backend;

export interface Submitted {
  cmd: Command;
  outcome: CommandOutcome;
}

export interface P1World<R extends RemoteTestHost = FakeRemote> {
  s: CoreSim;
  remote: R;
  /** 连接管理、远端进程管理、进程管理器：restart() 之后换成新的一套。 */
  reg: MachineRegistry;
  rpm: RemoteProcessManager;
  pm: ReturnType<typeof createProcessManager>;
  m: string;
  dotId: string;
  remoteWs: string;
  repo: string;
  submitted: Submitted[];
  /** 测试台的总线（命令照 CoreSim 跑，记进 submitted）：监工、执行器的 sink 用它。 */
  bus: { submit(cmd: Command): Promise<CommandOutcome> };
  /** 拿指纹 → 确认 → 连上（走 core 的 machine.probe、machine.confirm_host_key、machine.connect 动作）。 */
  connect(opts?: { probeExistingProject?: boolean }): Promise<void>;
  /** 派一个服务器上的 Agent（默认只读），返回 agentId；agent.start 动作留着。 */
  spawnAgent(preset?: AgentPreset): string;
  /** 照驱动的做法起这个 Agent 的进程（经进程管理器）。 */
  spawnProcess(agentId: string, command: string, args: string[], env?: Record<string, string>): Promise<ManagedChild>;
  /** agent.start 成功、这一轮跑起来。 */
  boot(agentId: string, processId: string): void;
  ofType(type: string): Submitted[];
  /** 这种命令提交时先停住（模拟总线忙），返回放行的函数。 */
  gate(type: string): () => void;
  /** 正停在 gate 上的命令种类。 */
  holding(): string[];
  /** 模拟 OpenDots 崩溃后重启：旧的连接管理直接杀掉（ssh 断，助手读到 EOF 收尾、运行记录留着），换一套新的；库（CoreSim）照旧。 */
  restart(): void;
  dispose(): Promise<void>;
}

let bundle: HelperBundle | null = null;
export async function helperBundle(): Promise<HelperBundle> {
  bundle ??= await ensureHelperBundle();
  return bundle;
}

function remoteRuntime(s: CoreSim, machineId: string): AgentRuntime {
  const base = builtinRuntime("rt:codex", s.now)!;
  const id = remoteRuntimeId("codex", machineId);
  const rt: AgentRuntime = {
    ...base,
    id,
    name: "Codex@box",
    source: "machine",
    enabled: true,
    accountId: `acc:${id.slice(3)}`,
    machineId,
    remote: { executable: null, configDir: null, readUserSettings: null },
    modelApi: null,
    launch: null,
    claude: null,
    status: { ...base.status, state: "ready", version: "fixture", capabilities: CODEX_CAPABILITIES },
  };
  s.state.applyEvent({ type: "runtime.updated", payload: rt });
  return rt;
}

/** 起"服务器"的函数（默认假远端；S1 换成本机 sshd，local-sshd.ts）。 */
export type StartRemote<R extends RemoteTestHost> = (o: { alias: string; machineId: string; env?: Record<string, string> }) => Promise<R>;

export async function p1World<R extends RemoteTestHost = FakeRemote>(
  opts: {
    /** S1（m7-spec 15.2）：换一种"服务器"。默认假远端（startFakeRemote）。 */
    remote?: StartRemote<R>;
    platform?: NodeJS.Platform;
    backoffMs?: number[];
    /** G2：重连清理之后、这条连接算清理完之前（6.4 的陈旧锁在这里处理）。 */
    afterCleanup?: (machineId: string, info: { gone: string[] }) => Promise<void>;
    onSettled?: (machineId: string) => void;
    /** R1：处理由真实助手转回的 /mcp 请求。 */
    ingress?: IngressHandler;
    /**
     * N1：连上后照实用沙箱探测的结果（W1 的用例）。默认等探测跑完（假远端默认没有 codex，探测报"用不了"），
     * 再当它能用：没探测完、或者没有沙箱的服务器上 core 不派不是完全访问的 Codex（m7-spec 8.3）。
     */
    realSandbox?: boolean;
    /** 随助手传过去的 claude-runner.mjs（A2：测试里换成假的；参数是假远端的 home）。默认不传。 */
    runner?: (home: string) => Buffer;
    /** 假远端的环境里另加的（登录环境里的变量）。 */
    remoteEnv?: Record<string, string>;
    /** 本机密钥库里的值（RemoteProcessManager 的绊线，8.4）。 */
    localSecrets?: () => { name: string; value: string }[];
  } = {},
): Promise<P1World<R>> {
  const b = await helperBundle();
  const fs = realFs();
  const s = new CoreSim(new Date().toISOString());
  // CoreSim 的编号按顺序从 1 起；实例编号、进程编号又拼进服务器上的 systemd scope 名字。
  // 几个测试文件并行跑时编号一样，scope 名字就撞上（"already loaded"），一个会杀掉另一个的进程。
  // 每个测试世界从一个随机起点开始编号，互不相撞。
  (s as unknown as { counter: number }).counter = randomInt(1, 2 ** 36);
  const submitted: Submitted[] = [];
  const holds = new Map<string, Promise<void>>();
  const holding: string[] = [];
  const releases: (() => void)[] = [];
  const bus = {
    async submit(cmd: Command): Promise<CommandOutcome> {
      const h = holds.get(cmd.body.type);
      if (h) {
        holding.push(cmd.body.type);
        await h;
        holding.splice(holding.indexOf(cmd.body.type), 1);
      }
      // 每条命令往前走 1 毫秒：machine.cleaned 按 link.since 和进程记录的 updatedAt 比先后（4.4）
      s.advance(1);
      let outcome: CommandOutcome;
      try {
        const r = s.try(cmd.actor, cmd.body as CommandBodyInput, cmd.commandId);
        outcome = r.ok
          ? { status: "accepted", commandId: cmd.commandId, sequence: s.state.lastSequence(), result: r.result, duplicate: false }
          : { status: "rejected", commandId: cmd.commandId, code: r.code as never, message: r.message, duplicate: false };
      } catch (e) {
        outcome = { status: "rejected", commandId: cmd.commandId, code: "internal" as never, message: e instanceof Error ? e.message : String(e), duplicate: false };
      }
      submitted.push({ cmd, outcome });
      return outcome;
    },
  };

  // 本机的 Dot 和项目（照 core 测试的 setup）
  const local = s.run("user", { type: "project.create", payload: { name: "demo", rootPath: "/tmp/demo", isGitRepo: true, defaultBranch: "main" } }).result as { projectId: string };
  const dotId = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", name: "小点", model: { provider: "faux", modelId: "faux-1" }, projectIds: [local.projectId] } }).result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate");
  s.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce: "abcd1234", systemPrompt: "sys", tools: [] } } });
  s.succeed(rot);
  s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  const m = (s.run("user", { type: "machine.create", payload: { name: "box", sshAlias: "box", singleUserAck: true } } as CommandBodyInput).result as { machineId: string }).machineId;

  const remoteOpts = { alias: "box", machineId: m, ...(opts.remoteEnv ? { env: opts.remoteEnv } : {}) };
  const remote = (opts.remote ? await opts.remote(remoteOpts) : await startFakeRemote(remoteOpts)) as R;
  remote.installBin("getent", `#!/bin/sh\nprintf 'x:x:%s:0::%s:/bin/sh\\n' "$(id -u)" '${remote.home}'\n`);
  const localDir = fs.mkdtempSync(join(tmpdir(), "odr-p1-local-"));
  const repo = posix.join(remote.home, "repo");
  fs.mkdirSync(repo, { recursive: true });

  let n = 0;
  const ids = { newId: (k: Parameters<CoreSim["newId"]>[0]) => s.newId(k) };
  const clock = { now: () => s.now, nowMs: () => Date.now() };
  /** 一套连接管理、远端进程管理、进程管理器，照 app.ts 接线（lateLost、remoteProcesses）。 */
  const build = () => {
    let rpmRef: RemoteProcessManager | null = null;
    const reg: MachineRegistry = new MachineRegistry({
      store: s.state as never,
      bus,
      clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      platform: "linux",
      hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LANG: "C.UTF-8" },
      knownHostsPath: join(localDir, "remote", "known_hosts"),
      pendingKeysPath: join(localDir, "remote", "pending_known_hosts"),
      tmpDir: join(localDir, "tmp"),
      payload: async () => ({ helper: fs.readFileSync(b.file), runner: opts.runner ? opts.runner(remote.home) : null }),
      sshProgram: () => remote.sshPath,
      newId: () => `id${++n}`,
      tuning: { backoffMs: opts.backoffMs ?? [100], heartbeat: null },
      remoteProcesses: () => rpmRef,
      ...(opts.afterCleanup ? { afterCleanup: opts.afterCleanup } : {}),
      ...(opts.onSettled ? { onSettled: opts.onSettled } : {}),
      ...(opts.ingress ? { ingress: opts.ingress } : {}),
    });
    const rpm = new RemoteProcessManager({
      sink: bus,
      ids,
      clock,
      session: (id) => reg.get(id)?.current ?? null,
      linkSettled: async (id) => {
        await reg.get(id)?.link.idle();
      },
      lateLost: (id, session, processIds) => reg.reportLateLost(id, session, processIds),
      streamCloseTimeoutMs: 2_000,
      terminateTimeoutMs: 5_000,
      ...(opts.localSecrets ? { localSecrets: opts.localSecrets } : {}),
    });
    rpmRef = rpm;
    const pm = createProcessManager({
      sink: bus,
      ids,
      clock,
      platform: opts.platform ?? "linux",
      paths: { dataDir: localDir } as never,
      backend: forbiddenBackend,
      remote: rpm,
    });
    return { reg, rpm, pm };
  };
  let parts = build();
  const ctx = { attempt: 1, signal: new AbortController().signal } as never;
  let remoteWs = "";

  const w: P1World<R> = {
    s,
    remote,
    get reg() {
      return parts.reg;
    },
    get rpm() {
      return parts.rpm;
    },
    get pm() {
      return parts.pm;
    },
    m,
    dotId,
    get remoteWs() {
      return remoteWs;
    },
    repo,
    submitted,
    bus,
    async connect({ probeExistingProject = false } = {}) {
      const reg = parts.reg;
      const probe = s.one("machine.probe");
      await reg.handlers()["machine.probe"](probe as never, ctx);
      s.succeed(probe);
      const fps = s.get("machines", m).pendingHostKeys;
      if (fps === null) throw new Error("没拿到指纹");
      s.run("user", { type: "machine.confirm_host_key", payload: { machineId: m, fingerprints: fps } } as CommandBodyInput);
      const conn = s.one("machine.connect");
      await reg.handlers()["machine.connect"](conn as never, ctx);
      s.succeed(conn);
      await until(() => reg.get(m)?.status === "ready" && s.get("machines", m).link.state === "ready", 30_000, "连上");
      remoteRuntime(s, m);
      if (opts.realSandbox !== true) {
        // 等连上后的那次沙箱探测跑完，再当它能用（见 realSandbox）
        await until(() => s.get("machines", m).facts?.sandbox != null, 30_000, "沙箱探测完");
        const facts = s.get("machines", m).facts!;
        s.state.applyEvent({ type: "machine.updated", payload: { ...s.get("machines", m), facts: { ...facts, sandbox: { state: "ok" } } } });
      }
      let rootPath = repo;
      let defaultBranch = "main";
      if (probeExistingProject) {
        const probed = await probeRemoteProjectDir(reg.workspaceIo(m), s.get("machines", m).facts?.distro ?? null, repo);
        if (probed.problem || !probed.isGitRepo || !probed.rootPath) throw new Error(probed.problem ?? "临时 SSH 项目探测未找到 Git 仓库");
        rootPath = probed.rootPath;
        defaultBranch = probed.defaultBranch;
      }
      const prj = s.run("user", { type: "project.create", payload: { name: "远端", rootPath, defaultBranch, isGitRepo: true, machineId: m } }).result as { projectId: string; workspaceId: string };
      s.run("user", { type: "dot.update", payload: { dotId, projectIds: [local.projectId, prj.projectId] } });
      remoteWs = prj.workspaceId;
    },
    spawnAgent(preset = "read_only") {
      const r = s.run("user", { type: "agent.spawn", payload: { dotId, workspaceId: remoteWs, title: "看代码", brief: "读一下 README", preset } });
      return (r.result as { agentId: string }).agentId;
    },
    spawnProcess(agentId, command, args, env = {}) {
      const a = s.get("agents", agentId);
      const spec: SpawnSpec = {
        machine: { kind: "remote", machineId: m },
        owner: { kind: "agent", id: agentId },
        agentId,
        generation: a.generation,
        command,
        args,
        cwd: repo,
        env: { PATH: "/usr/bin:/bin", [FAKE_REMOTE_MARKER]: remote.id, ...env },
      };
      return parts.pm.spawn(spec);
    },
    boot(agentId, processId) {
      const eff = s.one("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
      s.succeed(eff, { nativeThreadId: `thr-${agentId.slice(-4)}`, processId, headCommit: "c0ffee" } as never);
      const a = s.get("agents", agentId);
      s.ingest(agentId, { type: "turn.updated", turnId: a.currentTurnId!, status: "running", nativeTurnId: "t1" });
    },
    ofType(type) {
      return submitted.filter((x) => x.cmd.body.type === type);
    },
    gate(type) {
      let resolve!: () => void;
      holds.set(type, new Promise<void>((res) => (resolve = res)));
      const release = () => {
        holds.delete(type);
        resolve();
      };
      releases.push(release);
      return release;
    },
    holding: () => [...holding],
    restart() {
      parts.reg.kill();
      parts = build();
    },
    async dispose() {
      for (const r of releases.splice(0)) r();
      await parts.reg.shutdown(5_000).catch(() => {});
      parts.reg.kill();
      await remote.dispose();
      fs.rmSync(localDir, { recursive: true, force: true });
    },
  };
  return w;
}
