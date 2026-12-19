// SPDX-License-Identifier: GPL-3.0-or-later
// 用假的平台实现测进程管理器的流程：命令的顺序、结束原因、启动中途被结束、清理时的筛选。
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { Command, CommandOutcome, ManagedProcess, SpawnSpec } from "@opendots/contracts";
import { Draft } from "../../../core/src/draft.ts";
import { workspaceWriteLockHeld } from "../../../core/src/handlers/helpers.ts";
import { processHandlers } from "../../../core/src/handlers/process.ts";
import { MemoryState } from "../../../core/src/memory.ts";
import { assertLocalRecord, type Backend, type ContainerHandle, type LaunchInput, type Launched } from "./backend.ts";
import { createLinuxBackend } from "./linux.ts";
import { createProcessManager, isRemoteRecord, type ProcessManagerDeps, type RemoteProcesses } from "./manager.ts";
import { createPgroupBackend } from "./pgroup.ts";
import { posixJoin, windowsJoin } from "./quote.ts";
import { createWindowsBackend } from "./windows.ts";

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  pid = 4242;
  exit(code: number | null, signal: string | null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

function fakeBackend() {
  const launches: { input: LaunchInput; child: FakeChild; ready: (h: Partial<ContainerHandle> | Error) => void; killed: number }[] = [];
  const cleaned: string[] = [];
  const backend: Backend = {
    strategy: async () => "fake",
    async launch(input): Promise<Launched> {
      const child = new FakeChild();
      let ready!: (h: Partial<ContainerHandle> | Error) => void;
      const entry = { input, child, ready: (h: Partial<ContainerHandle> | Error) => ready(h), killed: 0 };
      const p = new Promise<ContainerHandle>((resolve, reject) => {
        ready = (h) => {
          if (h instanceof Error) return reject(h);
          resolve({
            pid: child.pid,
            container: "fake:1",
            startedAtOs: "t0",
            ensureGone: async (rootExited) => {
              if (!rootExited && child.exitCode === null && child.signalCode === null) {
                entry.killed++;
                child.exit(null, "SIGKILL");
              }
            },
            release: async () => {},
            ...h,
          });
        };
      });
      launches.push(entry);
      return { child: child as unknown as ChildProcess, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, ready: p };
    },
    async cleanupRecord(rec) {
      cleaned.push(rec.id);
      return rec.id !== "prc_fail";
    },
    async cleanupOrphans() {},
    async cleanupPlatform() {
      return true;
    },
  };
  return { backend, launches, cleaned };
}

function setup(logger?: ProcessManagerDeps["logger"]) {
  const commands: Command[] = [];
  const sink = {
    async submit(cmd: Command): Promise<CommandOutcome> {
      commands.push(cmd);
      return { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: false };
    },
  };
  const fb = fakeBackend();
  let n = 0;
  const pm = createProcessManager({
    sink,
    ids: { newId: () => `prc_${++n}` },
    clock: { now: () => "2026-11-15T00:00:00.000Z", nowMs: () => 0 },
    platform: process.platform,
    paths: { dataDir: "/tmp/x" } as never,
    backend: fb.backend,
    logger,
  });
  return { pm, commands, sink, ...fb };
}

const spec: SpawnSpec = {
  machine: { kind: "local" },
  owner: { kind: "agent", id: "ag_1" },
  agentId: "ag_1",
  generation: 2,
  command: process.execPath,
  args: ["-c", "echo hi"],
  cwd: process.cwd(),
  env: { PATH: "/bin" },
};

/** 等到第 i 次启动出现（launch 是异步的）。 */
async function launched(fb: ReturnType<typeof setup>, i: number) {
  while (!fb.launches[i]) await new Promise((r) => setImmediate(r));
  return fb.launches[i]!;
}

/** Apply actual core process handlers so the barrier is tested against its lease. */
function observeCoreLease(s: ReturnType<typeof setup>) {
  const state = new MemoryState();
  const context = { now: "2026-11-15T00:00:00.000Z", newId: () => "eff_fixture" };
  const submit = s.sink.submit;
  s.sink.submit = async (cmd): Promise<CommandOutcome> => {
    const outcome = await submit(cmd);
    const draft = new Draft(state, context);
    if (cmd.body.type === "process.started") processHandlers["process.started"](draft, { ...cmd, body: cmd.body });
    if (cmd.body.type === "process.exited") processHandlers["process.exited"](draft, { ...cmd, body: cmd.body });
    state.apply(draft.output(), cmd.commandId, cmd.issuedAt);
    return outcome;
  };
  return { state, held: () => workspaceWriteLockHeld(new Draft(state, context), "ws_fixture") };
}

describe("进程管理器的流程", () => {
  it("输出在注册监听前先存着；自己退出时结束原因为 null", async () => {
    const s = setup();
    const p = s.pm.spawn(spec);
    const l = await launched(s, 0);
    l.child.stdout.write("early ");
    l.ready({});
    const child = await p;
    let out = "";
    child.onStdout((c) => (out += c));
    l.child.stdout.write("late");
    await new Promise((r) => setImmediate(r));
    expect(out).toBe("early late");
    l.child.exit(0, null);
    expect(await child.exited).toEqual({ code: 0, signal: null });
    expect(s.commands.map((c) => c.commandId)).toEqual(["cmd:proc:prc_1:started", "cmd:proc:prc_1:exited"]);
    expect(s.commands[0]).toMatchObject({ actor: "process", issuedAt: "2026-11-15T00:00:00.000Z", body: { payload: { generation: 2, pid: 4242, container: "fake:1", startedAtOs: "t0", commandLine: (process.platform === "win32" ? windowsJoin : posixJoin)([spec.command, ...spec.args]) } } });
    expect(s.commands[1]!.body).toMatchObject({ payload: { exitCode: 0, terminateReason: null } });
  });

  it("启动中途被 terminateOwner：进了容器就结束，照样先 started 后 exited，原因是传进来的", async () => {
    const s = setup();
    const p = s.pm.spawn(spec);
    const l = await launched(s, 0);
    const t = s.pm.terminateOwner("agent", "ag_1", "stop");
    l.ready({});
    const child = await p;
    expect(await t).toEqual(["prc_1"]);
    expect(await child.exited).toEqual({ code: null, signal: "SIGKILL" });
    expect(l.killed).toBe(1);
    expect(s.commands.map((c) => c.body.type)).toEqual(["process.started", "process.exited"]);
    expect(s.commands[1]!.body).toMatchObject({ payload: { terminateReason: "stop" } });
  });

  it("terminate 等到 process.exited 提交以后才返回", async () => {
    const s = setup();
    const p = s.pm.spawn(spec);
    (await launched(s, 0)).ready({});
    const child = await p;
    await s.pm.terminate(child.processId, "idle_close");
    expect(s.commands.at(-1)!.body).toMatchObject({ type: "process.exited", payload: { terminateReason: "idle_close" } });
    // 不认识的编号直接返回。
    await s.pm.terminate("prc_unknown", "stop");
  });

  it("可信退出屏障完成前不发布 process.exited，核心写锁保持占用", async () => {
    const s = setup();
    const lease = observeCoreLease(s);
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    const beforeExit = vi.fn(async () => { await barrier; });
    const release = vi.fn(async () => {});
    const pending = s.pm.spawn({ ...spec, owner: { kind: "workspace", id: "ws_fixture" }, agentId: null, beforeExit });
    const l = await launched(s, 0);
    l.ready({ release });
    const child = await pending;
    expect(lease.held()).toBe(true);
    l.child.exit(0, null);
    let stopped = false;
    const stop = s.pm.terminate(child.processId, "stop").then(() => { stopped = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(beforeExit).toHaveBeenCalledExactlyOnceWith({ code: 0, signal: null });
    expect(lease.state.get("processes", child.processId)?.status).toBe("running");
    expect(lease.held()).toBe(true);
    expect(stopped).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(s.commands.map((cmd) => cmd.body.type)).toEqual(["process.started"]);
    releaseBarrier();
    await Promise.all([child.exited, stop]);
    expect(lease.state.get("processes", child.processId)?.status).toBe("exited");
    expect(lease.held()).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(s.commands.map((cmd) => cmd.body.type)).toEqual(["process.started", "process.exited"]);
  });

  it("可信退出屏障失败保留 running 记录和写锁，退出/停止均可观察失败", async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const s = setup(logger);
    const lease = observeCoreLease(s);
    const failure = new Error("fixture writeback cleanup failed");
    const beforeExit = vi.fn(async () => { throw failure; });
    const release = vi.fn(async () => {});
    const pending = s.pm.spawn({ ...spec, owner: { kind: "workspace", id: "ws_fixture" }, agentId: null, beforeExit });
    const l = await launched(s, 0);
    l.ready({ release });
    const child = await pending;
    l.child.exit(0, null);
    // Neither public waiter has a consumer yet: the manager must still handle
    // its rejected promises internally without losing the observable failure.
    await new Promise((resolve) => setImmediate(resolve));
    await expect(child.exited).rejects.toBe(failure);
    await expect(s.pm.terminate(child.processId, "stop")).rejects.toBe(failure);
    await expect(s.pm.terminateOwner("workspace", "ws_fixture", "stop")).rejects.toBe(failure);
    expect(beforeExit).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    expect(lease.state.get("processes", child.processId)?.status).toBe("running");
    expect(lease.held()).toBe(true);
    expect(s.commands.map((cmd) => cmd.body.type)).toEqual(["process.started"]);
    expect(await s.pm.cleanupLeftovers([lease.state.get("processes", child.processId)!])).toEqual([]);
    expect(s.cleaned).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith("受管进程可信收尾失败，保留运行记录与占用", expect.objectContaining({ processId: child.processId }));
  });

  it("树退出确认连续失败超过五次仍保留登记和容器，确认成功后才完成退出和停止", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const logger = { warn: vi.fn(), error: vi.fn() };
      const s = setup(logger);
      let confirmed = false;
      const ensureGone = vi.fn(async (rootExited: boolean) => {
        if (rootExited && !confirmed) throw new Error("后代进程仍然存活");
      });
      const release = vi.fn(async () => {});
      const p = s.pm.spawn(spec);
      const l = await launched(s, 0);
      l.ready({ ensureGone, release });
      const child = await p;
      let exited = false;
      const exit = child.exited.then(() => { exited = true; });
      l.child.exit(0, null);
      await vi.advanceTimersByTimeAsync(0);
      let stopped = false;
      const stop = s.pm.terminate(child.processId, "stop").then(() => { stopped = true; });

      await vi.advanceTimersByTimeAsync(11_200);
      expect(ensureGone.mock.calls.filter(([rootExited]) => rootExited)).toHaveLength(7);
      expect(release).not.toHaveBeenCalled();
      expect(exited).toBe(false);
      expect(stopped).toBe(false);
      expect(s.commands.map((c) => c.body.type)).toEqual(["process.started"]);
      expect(await s.pm.cleanupLeftovers([{ id: child.processId, status: "running" } as ManagedProcess])).toEqual([]);
      expect(s.cleaned).toEqual([]);
      expect(logger.error).toHaveBeenLastCalledWith("没能确认进程树已经结束，保留容器并继续等待", expect.objectContaining({
        processId: child.processId, container: "fake:1", attempt: 7, retryInMs: 5_000, error: "后代进程仍然存活",
      }));

      await vi.advanceTimersByTimeAsync(4_999);
      expect(ensureGone.mock.calls.filter(([rootExited]) => rootExited)).toHaveLength(7);
      confirmed = true;
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([exit, stop]);
      expect(release).toHaveBeenCalledOnce();
      expect(s.commands.map((c) => c.body.type)).toEqual(["process.started", "process.exited"]);
      expect(exited).toBe(true);
      expect(stopped).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([false, true])("平台命令的树退出确认持续失败时结果保持未完成，确认成功才释放（取消：%s）", async (aborted) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const s = setup();
      const controller = new AbortController();
      let confirmed = false;
      let finished = false;
      const result = s.pm.runPlatform(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, signal: controller.signal }).then(
        (value) => { finished = true; return { value }; },
        (error: unknown) => { finished = true; return { error }; },
      );
      const l = await launched(s, 0);
      const ensureGone = vi.fn(async (rootExited: boolean) => {
        if (!rootExited) l.child.exit(null, "SIGKILL");
        else if (!confirmed) throw new Error("后代进程仍然存活");
      });
      const release = vi.fn(async () => {});
      l.ready({ ensureGone, release });
      await vi.advanceTimersByTimeAsync(0);
      if (aborted) controller.abort();
      else l.child.exit(0, null);

      await vi.advanceTimersByTimeAsync(11_200);
      expect(ensureGone.mock.calls.filter(([rootExited]) => rootExited)).toHaveLength(7);
      expect(release).not.toHaveBeenCalled();
      expect(finished).toBe(false);
      confirmed = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await result).toMatchObject(aborted ? { error: { name: "PlatformCommandError", kind: "aborted" } } : { value: { code: 0 } });
      expect(release).toHaveBeenCalledOnce();
      expect(finished).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("启动登记被拒绝后也等到整棵进程树确认退出才报启动失败", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const s = setup();
      const submit = s.sink.submit;
      s.sink.submit = async (cmd): Promise<CommandOutcome> => {
        await submit(cmd);
        return { status: "rejected", commandId: cmd.commandId, code: "internal", message: "登记失败", duplicate: false };
      };
      let confirmed = false;
      let finished = false;
      const result = s.pm.spawn(spec).then(
        () => { finished = true; return null; },
        (error: unknown) => { finished = true; return error; },
      );
      const l = await launched(s, 0);
      const ensureGone = vi.fn(async (rootExited: boolean) => {
        if (!rootExited) l.child.exit(null, "SIGKILL");
        else if (!confirmed) throw new Error("后代进程仍然存活");
      });
      const release = vi.fn(async () => {});
      l.ready({ ensureGone, release });

      await vi.advanceTimersByTimeAsync(11_200);
      expect(ensureGone.mock.calls.filter(([rootExited]) => rootExited)).toHaveLength(7);
      expect(release).not.toHaveBeenCalled();
      expect(finished).toBe(false);
      confirmed = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await result).toMatchObject({ message: "process.started 没有被接受：登记失败" });
      expect(release).toHaveBeenCalledOnce();
      expect(s.commands.map((c) => c.body.type)).toEqual(["process.started"]);
      expect(finished).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("没能进入容器时报错带上标准错误输出，不提交任何命令", async () => {
    const s = setup();
    const p = s.pm.spawn(spec);
    const l = await launched(s, 0);
    l.child.stderr.write("Failed to connect to bus\n");
    await new Promise((r) => setImmediate(r));
    l.ready(new Error("进程没能进入 cgroup"));
    await expect(p).rejects.toThrow("进程没能进入 cgroup：Failed to connect to bus");
    expect(s.commands).toEqual([]);
  });

  it("清理残留只处理没结束、也不是这次启动的记录；返回确认清理掉的", async () => {
    const s = setup();
    const rec = (id: string, status: "running" | "exited" = "running") => ({ id, status, container: "fake" }) as ManagedProcess;
    const p = s.pm.spawn(spec);
    (await launched(s, 0)).ready({});
    await p;
    expect(await s.pm.cleanupLeftovers([rec("prc_old"), rec("prc_done", "exited"), rec("prc_fail"), rec("prc_1")])).toEqual(["prc_old"]);
    expect(s.cleaned).toEqual(["prc_old", "prc_fail"]);
  });
});

describe("平台 git 的容器清理：如实报告能不能确认平台的 git 都已结束（6.7）", () => {
  it("进程管理器原样转交后端的结论", async () => {
    const s = setup();
    expect(await s.pm.cleanupPlatformContainer()).toBe(true);
    s.backend.cleanupPlatform = async () => false;
    expect(await s.pm.cleanupPlatformContainer()).toBe(false);
  });

  it("进程组方式（macOS、Linux 的回退）没有平台容器，确认不了：返回 false", async () => {
    const table = { startTime: async () => null, argv: async () => null } as unknown as Parameters<typeof createPgroupBackend>[0]["table"];
    expect(await createPgroupBackend({ table, platform: "darwin", name: "darwin-pgroup" }).cleanupPlatform()).toBe(false);
    // Linux 指定（或者探测后回退到）进程组：同样确认不了。指定时不做任何探测。
    expect(await createLinuxBackend({ dataDir: "/tmp/odpm-unused", force: "pgroup" }).cleanupPlatform()).toBe(false);
  });
});

// ---------- 里程碑 7：按机器分派（m7-spec 3.2、4.10、12.4 第 3 条） ----------

function fakeRemote() {
  const spawned: SpawnSpec[] = [];
  const terminated: string[] = [];
  const cleaned: string[] = [];
  const live = new Set<string>();
  const remote: RemoteProcesses = {
    async spawn(s) {
      spawned.push(s);
      const processId = `prc_remote_${spawned.length}`;
      live.add(processId);
      return { processId, pid: 7, write() {}, closeStdin() {}, onStdout() {}, onStderr() {}, exited: new Promise(() => {}) };
    },
    async terminate(id) {
      terminated.push(id);
      live.delete(id);
    },
    async terminateOwner(_k, id) {
      return id === "ag_1" ? ["prc_remote_1"] : [];
    },
    has: (id) => live.has(id),
    async cleanupRecord(rec) {
      cleaned.push(rec.id);
      return false;
    },
  };
  return { remote, spawned, terminated, cleaned };
}

function setupWithRemote(platform: NodeJS.Platform, remote: ProcessManagerDeps["remote"]) {
  const commands: Command[] = [];
  const fb = fakeBackend();
  const pm = createProcessManager({
    sink: {
      async submit(cmd) {
        commands.push(cmd);
        return { status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false };
      },
    },
    ids: { newId: () => "prc_local" },
    clock: { now: () => "2026-11-15T00:00:00.000Z", nowMs: () => 0 },
    platform,
    paths: { dataDir: "/tmp/x" } as never,
    backend: fb.backend,
    ...(remote === undefined ? {} : { remote }),
  });
  return { pm, commands, ...fb };
}

const remoteSpec: SpawnSpec = {
  ...spec,
  machine: { kind: "remote", machineId: "mch_1" },
  // 本机没有这个命令、也没有这个 PATH：走了本机的 resolveArgv 就会报找不到
  command: "codex-only-on-server",
  cwd: "/home/u/repo",
  env: { PATH: "/home/u/.local/bin" },
};

describe("按机器分派（里程碑 7）", () => {
  it("远端拒绝本机退出屏障，不能静默丢弃可信收尾", async () => {
    const r = fakeRemote();
    const s = setupWithRemote("win32", r.remote);
    await expect(s.pm.spawn({ ...remoteSpec, beforeExit: async () => {} })).rejects.toThrow(/远端进程不支持.*beforeExit/);
    expect(r.spawned).toEqual([]);
    expect(s.launches).toEqual([]);
    expect(s.commands).toEqual([]);
  });
  for (const platform of ["linux", "win32"] as const) {
    it(`远端的在最外层交给远端：不经本机的 resolveArgv、windowsJoin、后端（${platform}）`, async () => {
      const r = fakeRemote();
      const s = setupWithRemote(platform, () => r.remote);
      const child = await s.pm.spawn(remoteSpec);
      expect(child.processId).toBe("prc_remote_1");
      expect(r.spawned).toEqual([remoteSpec]);
      expect(s.launches).toEqual([]);
      // process.started 由远端那边提交，这里一条命令都不提交
      expect(s.commands).toEqual([]);
      // terminate、terminateOwner 也分派过去
      expect(await s.pm.terminateOwner("agent", "ag_1", "stop")).toEqual(["prc_remote_1"]);
      await s.pm.terminate("prc_remote_1", "stop");
      expect(r.terminated).toEqual(["prc_remote_1"]);
    });
  }

  it("没接上远端：服务器上的进程一律拒绝，本机后端不碰", async () => {
    const s = setupWithRemote("linux", undefined);
    await expect(s.pm.spawn(remoteSpec)).rejects.toThrow(/起不了服务器上的进程/);
    const later = setupWithRemote("linux", () => null);
    await expect(later.pm.spawn(remoteSpec)).rejects.toThrow(/起不了服务器上的进程/);
    expect([...s.launches, ...later.launches]).toEqual([]);
  });

  it("启动时的清理（4.10）：远端记录不交给本机后端、记录照旧算没确认；本机的照常", async () => {
    const r = fakeRemote();
    const s = setupWithRemote("linux", r.remote);
    const recs = [
      { id: "prc_local_old", status: "running", container: "fake", machineId: null },
      { id: "prc_remote_old", status: "running", container: `remote:mch_1:${"b".repeat(32)}:pgid:9`, machineId: "mch_1" },
      // 只带 machineId（container 坏了）也算远端，不交给本机后端
      { id: "prc_remote_odd", status: "running", container: "cgroup:/sys/fs/cgroup/x", machineId: "mch_1" },
    ] as ManagedProcess[];
    expect(await s.pm.cleanupLeftovers(recs)).toEqual(["prc_local_old"]);
    expect(s.cleaned).toEqual(["prc_local_old"]);
    expect(r.cleaned).toEqual(["prc_remote_old", "prc_remote_odd"]);
    // 没接上远端时也一样跳过
    const bare = setupWithRemote("linux", undefined);
    expect(await bare.pm.cleanupLeftovers(recs)).toEqual(["prc_local_old"]);
    expect(bare.cleaned).toEqual(["prc_local_old"]);
  });

  it("isRemoteRecord：remote: 前缀或带 machineId", () => {
    expect(isRemoteRecord({ container: "remote:m:b:x" })).toBe(true);
    expect(isRemoteRecord({ container: "pgid:1", machineId: "mch_1" })).toBe(true);
    expect(isRemoteRecord({ container: "pgid:1", machineId: null })).toBe(false);
  });
});

describe("本机后端拒绝远端记录（12.4 第 3 条）", () => {
  const remoteRec = { id: "prc_r", status: "running", pid: 1, startedAtOs: "t", commandLine: "x", container: `remote:mch_1:${"b".repeat(32)}:pgid:1`, machineId: "mch_1" } as ManagedProcess;
  const withMachine = { ...remoteRec, container: "pgid:1" } as ManagedProcess;

  it("assertLocalRecord", () => {
    expect(() => assertLocalRecord(remoteRec)).toThrow(/服务器上的/);
    expect(() => assertLocalRecord(withMachine)).toThrow(/服务器上的/);
    expect(() => assertLocalRecord({ ...remoteRec, container: "pgid:1", machineId: null })).not.toThrow();
  });

  it("linux、pgroup、windows 的 cleanupRecord 看到远端记录直接抛错", async () => {
    const table = { startTime: async () => null, argv: async () => null } as unknown as Parameters<typeof createPgroupBackend>[0]["table"];
    const backends = [
      createLinuxBackend({ dataDir: "/tmp/odpm-unused", force: "pgroup" }),
      createPgroupBackend({ table, platform: process.platform, name: "pgroup" }),
      createWindowsBackend({ dataDir: "/tmp/odpm-unused" }),
    ];
    for (const b of backends) {
      await expect(b.cleanupRecord(remoteRec)).rejects.toThrow(/服务器上的/);
      await expect(b.cleanupRecord(withMachine)).rejects.toThrow(/服务器上的/);
    }
  });
});
