// SPDX-License-Identifier: GPL-3.0-or-later
// 用假的平台实现测进程管理器的流程：命令的顺序、结束原因、启动中途被结束、清理时的筛选。
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { Command, CommandOutcome, ManagedProcess, SpawnSpec } from "@opendots/contracts";
import type { Backend, ContainerHandle, LaunchInput, Launched } from "./backend.ts";
import { createLinuxBackend } from "./linux.ts";
import { createProcessManager, type ProcessManagerDeps } from "./manager.ts";
import { createPgroupBackend } from "./pgroup.ts";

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
    platform: "linux",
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
  command: "/bin/sh",
  args: ["-c", "echo hi"],
  cwd: "/",
  env: { PATH: "/bin" },
};

/** 等到第 i 次启动出现（launch 是异步的）。 */
async function launched(fb: ReturnType<typeof setup>, i: number) {
  while (!fb.launches[i]) await new Promise((r) => setImmediate(r));
  return fb.launches[i]!;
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
    expect(s.commands[0]).toMatchObject({ actor: "process", issuedAt: "2026-11-15T00:00:00.000Z", body: { payload: { generation: 2, pid: 4242, container: "fake:1", startedAtOs: "t0", commandLine: "/bin/sh -c 'echo hi'" } } });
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
