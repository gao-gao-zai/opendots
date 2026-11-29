// SPDX-License-Identifier: GPL-3.0-or-later
// 绊线（m7-spec 12.4 第 4 条、15.1）：本机的 node:fs、node:child_process 碰到服务器路径（假远端的临时 home）就抛错、记下来。
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import { exec } from "node:child_process";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CODEX_CAPABILITIES,
  codexCapabilities,
  remoteRuntimeId,
  type Agent,
  type AgentDriver,
  type AgentRuntime,
  type AgentSession,
  type Command,
  type CommandBodyInput,
  type CommandOutcome,
  type ManagedChild,
  type OpenSessionInput,
  type ProcessManager,
  type SpawnSpec,
} from "@opendots/contracts";
import { builtinRuntime } from "@opendots/core";
import { CoreSim } from "@opendots/core/testing";
import { AgentSupervisor, SpawnRecorder } from "../../server/src/agents/supervisor.ts";
import { createRemoteAgentDirs } from "../../server/src/remote/dirs.ts";
import type { LocalMuxSession } from "../../server/src/remote/mux.ts";
import { remoteAgentTmpDir } from "../../server/src/remote/paths.ts";
import { MemoryOutputFeed, resolvePaths } from "../../server/src/runtime/basics.ts";
import { agentTmpDir, tmpName } from "../../server/src/runtime/tmp.ts";
import { RuntimeDriverRegistry } from "../../server/src/runtimes/registry.ts";
import type { ReadStore } from "../../server/src/types.ts";
import { p1World } from "./m7-p1-world.ts";
import {
  clearTripwireHits,
  type FakeRemote,
  installTripwire,
  realFs,
  startFakeRemote,
  TRIPWIRE_HOOK,
  TripwireError,
  tripwireHits,
  tripwireInstalled,
  tripwirePrefixes,
  uninstallTripwire,
} from "../src/index.ts";

describe.skipIf(process.platform === "win32")("同一进程里装上", () => {
  let remote: FakeRemote;
  beforeAll(async () => {
    remote = await startFakeRemote();
    installTripwire();
  });
  afterAll(async () => {
    uninstallTripwire();
    await remote.dispose();
  });
  afterEach(() => clearTripwireHits());

  it("建假远端时临时 home 自动成为前缀，dispose 后去掉", async () => {
    expect(tripwirePrefixes()).toContain(remote.home);
    const other = await startFakeRemote();
    expect(tripwirePrefixes()).toContain(other.home);
    await other.dispose();
    expect(tripwirePrefixes()).not.toContain(other.home);
  });

  it("fs 的同步、回调、promises、具名导入、命名空间导入都拦", async () => {
    const p = join(remote.home, ".opendots-remote", "x");
    expect(() => existsSync(p)).toThrow(TripwireError);
    expect(() => fs.mkdirSync(p, { recursive: true })).toThrow(/绊线/);
    expect(() => readFileSync(p)).toThrow(TripwireError);
    await expect(stat(p)).rejects.toThrow(TripwireError);
    await expect(fs.promises.readdir(remote.home)).rejects.toThrow(TripwireError);
    expect(() => fs.readFile(p, () => {})).toThrow(TripwireError);
    // 第二个参数也看（rename、symlink、copyFile）
    expect(() => fs.copyFileSync("/etc/hostname", join(remote.home, "y"))).toThrow(TripwireError);
    expect(tripwireHits().map((h) => h.api)).toEqual([
      "fs.existsSync",
      "fs.mkdirSync",
      "fs.readFileSync",
      "fs.promises.stat",
      "fs.promises.readdir",
      "fs.readFile",
      "fs.copyFileSync",
    ]);
  });

  it("child_process：命令、参数、cwd、env 的值都看；promisify 过的 exec 照样能用", async () => {
    expect(() => spawnSync("ls", [remote.home])).toThrow(TripwireError);
    expect(() => spawnSync("true", [], { cwd: remote.home })).toThrow(TripwireError);
    expect(() => spawnSync("true", [], { env: { X: `${remote.home}/bin` } })).toThrow(TripwireError);
    await expect(promisify(exec)(`ls ${remote.home}`)).rejects.toThrow(TripwireError);
    const ok = await promisify(exec)("echo ok");
    expect(ok.stdout.trim()).toBe("ok");
    expect(tripwireHits()).toHaveLength(4);
  });

  it("挂在函数上的 fs.realpathSync.native 还在，也拦", () => {
    expect(fs.realpathSync.native("/")).toBe("/");
    expect(() => fs.realpathSync.native(remote.home)).toThrow(TripwireError);
  });

  it("win32 写法（反斜杠）的服务器路径也拦", () => {
    expect(() => existsSync(`C:${remote.home.replaceAll("/", "\\")}\\.opendots-remote`)).toThrow(TripwireError);
  });

  it("错被吞了也记得下来", () => {
    try {
      mkdirSync(join(remote.home, "swallowed"));
    } catch {
      // 产品代码可能 try/catch 掉
    }
    expect(tripwireHits()).toHaveLength(1);
    expect(tripwireHits()[0]!.value).toContain("swallowed");
  });

  it("别的路径照常；测试台用 realFs() 读写临时 home 不拦", () => {
    expect(existsSync("/")).toBe(true);
    realFs().writeFileSync(join(remote.home, "ok.txt"), "x");
    expect(remote.readFile("ok.txt")).toBe("x");
    expect(tripwireHits()).toEqual([]);
  });

  it("拆掉以后换回原函数", () => {
    uninstallTripwire();
    expect(tripwireInstalled()).toBe(false);
    expect(existsSync(join(remote.home, "ok.txt"))).toBe(true);
    installTripwire();
    expect(() => existsSync(join(remote.home, "ok.txt"))).toThrow(TripwireError);
  });
});

describe.skipIf(process.platform === "win32")("--import 钩子", () => {
  it("挂在本机进程上：前缀从 OPENDOTS_TRIPWIRE_PREFIXES 来；它起的子进程不带钩子", () => {
    const prefix = "/nonexistent/odr-remote-hooktest";
    const script = `
      import { existsSync } from "node:fs";
      import { spawnSync } from "node:child_process";
      let tripped = "";
      try { existsSync(${JSON.stringify(`${prefix}/x`)}); } catch (e) { tripped = e.name; }
      // 子进程的参数里不能直接出现前缀（那样起它就会被拦）：拼出来
      const child = spawnSync(process.execPath, ["-e", "require('node:fs').existsSync('/nonexistent/odr-remote-' + 'hooktest/y'); console.log('child-ok')"], { encoding: "utf8", env: { PATH: process.env.PATH } });
      console.log(JSON.stringify({ tripped, child: child.stdout.trim() }));
    `;
    const r = spawnSync(process.execPath, ["--import", TRIPWIRE_HOOK, "--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", OPENDOTS_TRIPWIRE_PREFIXES: prefix },
    });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout.trim())).toEqual({ tripped: "TripwireError", child: "child-ok" });
  });
});

// 12.4 第 4 条点名的四个调用点：要等对应的块把远端分支接上（P1、A1、O1），在那里各补一条用例，用上面的绊线。
describe("12.4 第 4 条的四个调用点", () => {
  // 前两条（P1）在下面的"四个调用点里 P1 的两条"
  it.todo("Codex 驱动的 platform、windowsSandbox、gatedDriver、探测 cwd：Windows 模拟下远端 Codex 不等本机 winSandbox（A1）");
  it.todo("agentAndCwd 的 validateHostEnvironment 不在本机核对远端电脑任务（O1）");
});

// ---- 12.4 第 4 条里 P1 的两条：远端分支接上以后，装着绊线照样跑通、一次也不碰服务器路径 ----

const P1_INSTANCE = "0123456789abcdef0123456789abcdef";

describe.skipIf(process.platform === "win32")("四个调用点里 P1 的两条", () => {
  afterEach(() => {
    uninstallTripwire();
    clearTripwireHits();
  });

  it("ProcessManager.spawn（Windows 模拟）：远端的不经 resolveArgv、windowsJoin；cwd、PATH 都在服务器上，命令行按 posix 拼", async () => {
    const w = await p1World({ platform: "win32" });
    try {
      await w.connect();
      const agentId = w.spawnAgent();
      // 服务器上的 PATH 里有一个本机没有的目录；本机 resolveArgv 会去 stat 它、windowsJoin 会按 cmd.exe 引号拼
      const serverBin = `${w.remote.home}/bin`;
      installTripwire();
      const child = await w.spawnProcess(agentId, "sleep", ["30", "a b"], { PATH: `${serverBin}:/usr/bin:/bin` });
      expect(tripwireHits()).toEqual([]);
      uninstallTripwire();
      const rec = w.s.get("processes", child.processId);
      expect(rec.commandLine).toMatch(/^\/(usr\/)?bin\/sleep 30 'a b'$/);
      expect(rec.machineId).toBe(w.m);
      await w.pm.terminate(child.processId, "stop");
    } finally {
      uninstallTripwire();
      await w.dispose();
    }
  }, 90_000);

  describe("监工 codexInput、externalInput：服务器上的 Agent 不调本机 ensureDir、ensureAgentStateDir", () => {
    let remote: FakeRemote;
    let dataDir: string;
    beforeAll(async () => {
      remote = await startFakeRemote({ alias: "gpu1" });
      dataDir = realFs().mkdtempSync(join(tmpdir(), "odr-t1-sup-"));
    });
    afterAll(async () => {
      await remote.dispose();
      realFs().rmSync(dataDir, { recursive: true, force: true });
    });

    /** CoreSim 里一台连着的服务器、上面一个项目（根目录在假远端的 home 里）、一个派到它上面的 Agent。 */
    /**
     * platform 是 win32 时模拟 Windows 的本机（12.4 第 4 条末）：本机的目录按 win32 拼、本机的 agentTmpDir 照 Windows 规则
     * （Codex 不给，D-170）；服务器上的照样按 posix、照服务器的规则给。本机那几个函数服务器上的 Agent 一个都不该用到。
     */
    function world(kind: "codex" | "claude", agentOver: Partial<Agent> = {}, platform: "linux" | "win32" = "linux") {
      const localJoin = platform === "win32" ? win32.join : join;
      const localRoot = platform === "win32" ? "C:\\Users\\u\\AppData\\Local\\OpenDots" : dataDir;
      const s = new CoreSim();
      const local = s.run("user", { type: "project.create", payload: { name: "p", rootPath: "/tmp/p", isGitRepo: true } }).result as { projectId: string };
      const dotId = (s.run("user", { type: "dot.create", payload: { name: "d", workflowPolicy: "off", model: { provider: "faux", modelId: "m" }, projectIds: [local.projectId] } }).result as { dotId: string }).dotId;
      s.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce: "n", systemPrompt: "s", tools: [] } } });
      s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
      const m = (s.run("user", { type: "machine.create", payload: { name: "gpu1", sshAlias: "gpu1", singleUserAck: true } } as CommandBodyInput).result as { machineId: string }).machineId;
      for (const e of s.pending("machine.probe")) s.succeed(e);
      s.state.applyEvent({ type: "machine.updated", payload: { ...s.get("machines", m), hostKeys: [`SHA256:${"A".repeat(43)}`] } });
      s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: { machineIdHash: "a".repeat(64), uid: 1000 } } } as CommandBodyInput);
      for (const k of ["codex", "claude"] as const) {
        const base = builtinRuntime(k === "codex" ? "rt:codex" : "rt:claude", s.now)!;
        const id = remoteRuntimeId(k, m);
        s.state.applyEvent({
          type: "runtime.updated",
          payload: {
            ...base,
            id,
            name: `${k}@gpu1`,
            source: "machine",
            enabled: true,
            accountId: `acc:${id.slice(3)}`,
            machineId: m,
            remote: { executable: null, configDir: null, readUserSettings: k === "claude" ? true : null },
            modelApi: null,
            launch: null,
            claude: null,
            status: { ...base.status, state: "ready", version: "fixture", capabilities: CODEX_CAPABILITIES },
          } as AgentRuntime,
        });
      }
      const repo = `${remote.home}/repo`;
      const prj = s.run("user", { type: "project.create", payload: { name: "远端", rootPath: repo, isGitRepo: true, machineId: m } }).result as { projectId: string; workspaceId: string };
      s.run("user", { type: "dot.update", payload: { dotId, projectIds: [local.projectId, prj.projectId] } });
      const agentId = (s.run("user", { type: "agent.spawn", payload: { dotId, workspaceId: prj.workspaceId, title: "t", brief: "做事", preset: "workspace_write" } }).result as { agentId: string }).agentId;
      const runtimeId = remoteRuntimeId(kind, m);
      s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", agentId), runtimeId, driver: kind, stateDir: null, ...agentOver } as Agent });

      const opened: OpenSessionInput[] = [];
      const mkdirs: { machineId: string; dir: string }[] = [];
      const inner: ProcessManager = {
        async spawn(spec: SpawnSpec): Promise<ManagedChild> {
          return { processId: `prc_${spec.generation}`, pid: 1, write() {}, closeStdin() {}, onStdout() {}, onStderr() {}, exited: new Promise(() => {}) };
        },
        async terminate() {},
      };
      const recorder = new SpawnRecorder(inner);
      const driver = (k: "codex" | "claude" | "acp"): AgentDriver => ({
        kind: k,
        capabilities: codexCapabilities(),
        async probe() {
          return { version: null, loggedIn: null, models: [], windowsSandbox: null, message: null };
        },
        async openSession(input) {
          opened.push(input);
          const sess: AgentSession = {
            nativeThreadId: input.sessionId ?? "thr-1",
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
          return sess;
        },
      });
      const drivers = new RuntimeDriverRegistry({ codex: driver("codex"), runtime: (id) => s.state.get("agentRuntimes", id), build: (r) => driver(r.kind) });
      const paths = resolvePaths(dataDir, join(dataDir, "..", "odr-t1-sup.key"));
      const sup = new AgentSupervisor(
        {
          drivers,
          external: {
            env: ({ tmpDir }) => ({ PATH: "/usr/bin", ...(tmpDir ? { TMPDIR: tmpDir } : {}) }),
            // 本机的目录：服务器上的 Agent 一个都不该用到
            tmpDir: (id) => localJoin(localRoot, "tmp", "agents", tmpName(id)),
            stateDir: (id) => localJoin(localRoot, "agents", tmpName(id)),
            modelApi: { baseUrl: () => "http://127.0.0.1:1/p", issue: () => "tok", revokeGeneration() {}, revokeAgent() {} },
            secret: () => null,
          },
          store: s.state as unknown as ReadStore,
          sink: { submit: async (cmd: Command): Promise<CommandOutcome> => ({ status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false }) },
          clock: { now: () => s.now, nowMs: () => Date.parse(s.now) },
          paths,
          output: new MemoryOutputFeed(),
          activity: { touch() {}, lastActivity: () => null },
          mcp: { url: () => "http://127.0.0.1:1/mcp", issueToken: () => "mcp-tok", revokeAgent() {} },
          processes: inner,
          denyRead: () => [],
          agentEnv: () => ({ CODEX_ONLY: "1" }),
          // 照 app.ts：本机的按本机平台（Windows 上 Codex 不给，D-170）
          agentTmpDir: (id, preset) => agentTmpDir(localJoin(localRoot, "tmp"), platform, id, preset),
          // 照 app.ts（正式的 createRemoteAgentDirs）：路径按服务器的 home 和实例编号算，由助手的 fs.mkdirp 建
          remoteDirs: createRemoteAgentDirs({
            home: () => remote.home,
            instanceId: () => P1_INSTANCE,
            session: (machineId) =>
              ({
                isClosed: false,
                request: async (op: string, params: { path: string }) => {
                  if (op === "fs.mkdirp") mkdirs.push({ machineId, dir: params.path });
                  return {};
                },
              }) as unknown as LocalMuxSession,
          }),
          headCommit: async () => "head1",
        },
        recorder,
      );
      const start = () => {
        const eff = s.one("agent.start");
        return sup.handlers()["agent.start"](eff as never, { attempt: 1, signal: new AbortController().signal } as never);
      };
      return { s, m, agentId, opened, mkdirs, start };
    }

    for (const [kind, platform] of [
      ["codex", "linux"],
      ["claude", "linux"],
      ["codex", "win32"],
      ["claude", "win32"],
    ] as const) {
      it(`${kind}（${platform === "win32" ? "Windows 模拟" : "Linux"}）：私有临时目录是服务器上的路径、交给助手建；本机 fs 一次都不碰`, async () => {
        const t = world(kind, {}, platform);
        installTripwire();
        await t.start();
        expect(tripwireHits()).toEqual([]);
        uninstallTripwire();
        const dir = remoteAgentTmpDir(remote.home, P1_INSTANCE, t.agentId);
        expect(t.opened[0]!.tmpDir).toBe(dir);
        // 没被本机的 path 处理过（Windows 模拟下也是 posix，没有反斜杠、盘符）
        expect(dir.startsWith(`${remote.home}/`)).toBe(true);
        expect(dir).not.toMatch(/\\|^[A-Za-z]:/);
        expect(t.mkdirs).toEqual([{ machineId: t.m, dir }]);
        if (kind === "claude") expect(t.opened[0]!.stateDir).toBeNull();
        // 本机的同名目录没建
        expect(realFs().existsSync(join(dataDir, "tmp", "agents", tmpName(t.agentId)))).toBe(false);
        expect(realFs().existsSync(join(dataDir, "agents", tmpName(t.agentId)))).toBe(false);
      });
    }

    it("服务器上的 Agent 带着状态目录：config_mismatch，不在本机或服务器上悄悄建（Linux 和 Windows 模拟）", async () => {
      for (const platform of ["linux", "win32"] as const) {
        const t = world("claude", { stateDir: "x" }, platform);
        installTripwire();
        await expect(t.start()).rejects.toThrow(/服务器上的 Agent 不用状态目录/);
        expect(tripwireHits()).toEqual([]);
        uninstallTripwire();
        expect(t.mkdirs).toEqual([]);
      }
    });

    it("只读的 Codex：服务器上不给私有临时目录（D-170）、也不建，Windows 模拟下也一样", async () => {
      for (const platform of ["linux", "win32"] as const) {
        const t = world("codex", { preset: "read_only" }, platform);
        installTripwire();
        await t.start();
        expect(tripwireHits()).toEqual([]);
        uninstallTripwire();
        expect(t.opened[0]!.tmpDir).toBeNull();
        expect(t.mkdirs).toEqual([]);
      }
    });
  });
});
