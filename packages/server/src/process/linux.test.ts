// SPDX-License-Identifier: GPL-3.0-or-later
// 在这台 Linux 机器上真实地启动、结束进程树（m1-spec 4.5、5.8 第 1 步、6.7）。三种方案都测。
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Command, CommandOutcome, ManagedChild, ManagedProcess, SpawnSpec } from "@opendots/contracts";
import type { Paths } from "../types.ts";
import { PlatformCommandError } from "./api.ts";
import { instanceKey } from "./backend.ts";
import { cgroupRemove } from "./cgroup.ts";
import { createProcessManager } from "./manager.ts";
import { CommandNotFoundError } from "./resolve.ts";
import type { LinuxStrategy } from "./linux.ts";

const isLinux = process.platform === "linux";
const PATH_ENV = "/usr/local/bin:/usr/bin:/bin";

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

function systemdAvailable(): boolean {
  return isLinux && existsSync("/run/systemd/system") && existsSync("/usr/bin/systemd-run") && process.getuid?.() === 0;
}

function makePaths(dataDir: string): Paths {
  return {
    dataDir,
    dbFile: path.join(dataDir, "db.sqlite"),
    worktreesDir: path.join(dataDir, "worktrees"),
    outputsDir: path.join(dataDir, "outputs"),
    reportsDir: path.join(dataDir, "reports"),
    emptyHooksDir: path.join(dataDir, "hooks"),
    masterKeyFile: path.join(dataDir, "..", `${path.basename(dataDir)}-master.key`),
    logsDir: path.join(dataDir, "logs"),
    tmpDir: path.join(dataDir, "tmp"),
    memoryDir: path.join(dataDir, "memory"),
  };
}

function fakeSink(reject?: (cmd: Command) => string | null) {
  const commands: Command[] = [];
  const waiters: { pred: (c: Command) => boolean; resolve: (c: Command) => void }[] = [];
  return {
    commands,
    /** 等到某条命令被提交。 */
    waitFor(pred: (c: Command) => boolean): Promise<Command> {
      const found = commands.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
    async submit(cmd: Command): Promise<CommandOutcome> {
      commands.push(cmd);
      for (const w of waiters) if (w.pred(cmd)) w.resolve(cmd);
      const why = reject?.(cmd);
      if (why) return { status: "rejected", commandId: cmd.commandId, code: "rejected", message: why, duplicate: false };
      return { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: false };
    },
  };
}

/** 等 stdout 里出现一行匹配的内容。 */
function waitLine(child: ManagedChild, re: RegExp): Promise<RegExpExecArray> {
  return new Promise((resolve) => {
    let buf = "";
    child.onStdout((c) => {
      buf += c;
      const m = re.exec(buf);
      if (m) resolve(m);
    });
  });
}

function collect(child: ManagedChild): { out: () => string; err: () => string } {
  let out = "";
  let err = "";
  child.onStdout((c) => (out += c));
  child.onStderr((c) => (err += c));
  return { out: () => out, err: () => err };
}

function startedRecord(cmd: Command): ManagedProcess {
  if (cmd.body.type !== "process.started") throw new Error("not process.started");
  const p = cmd.body.payload;
  return {
    id: p.processId,
    machineId: null,
    ownerKind: p.ownerKind,
    ownerId: p.ownerId,
    agentId: p.agentId,
    generation: p.generation,
    pid: p.pid,
    startedAtOs: p.startedAtOs,
    commandLine: p.commandLine,
    container: p.container,
    status: "running",
    terminateReason: null,
    exitCode: null,
    updatedAt: new Date().toISOString(),
  };
}

/** 本进程所在的 cgroup 能不能自建子目录（root，或者委派给了当前用户）。 */
function ownCgroupWritable(): boolean {
  if (!isLinux || !existsSync("/sys/fs/cgroup/cgroup.controllers")) return false;
  const self = /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
  if (self === undefined) return false;
  try {
    accessSync(path.posix.join("/sys/fs/cgroup", self), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const strategies: LinuxStrategy[] = isLinux
  ? [...(systemdAvailable() ? (["systemd"] as const) : []), ...(ownCgroupWritable() ? (["cgroup"] as const) : []), "pgroup"]
  : ["pgroup"];

describe.skipIf(!isLinux).each(strategies)("Linux 进程管理器：%s", (strategy) => {
  let dataDir: string;
  let sink: ReturnType<typeof fakeSink>;
  const managers: ReturnType<typeof createProcessManager>[] = [];

  const make = (s = sink) => {
    const pm = createProcessManager({
      sink: s,
      ids: { newId: (k) => (k === "process" ? `prc_${randomUUID()}` : `x_${randomUUID()}`) },
      clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
      platform: "linux",
      paths: makePaths(dataDir),
      logger: { warn: () => {}, error: (m, meta) => console.error(m, meta) },
      linux: { force: strategy },
    });
    managers.push(pm);
    return pm;
  };

  const spec = (args: string[], over: Partial<SpawnSpec> = {}): SpawnSpec => ({
    machine: { kind: "local" },
    owner: { kind: "agent", id: "ag_test" },
    agentId: "ag_test",
    generation: 1,
    command: "/bin/sh",
    args,
    cwd: dataDir,
    env: { PATH: PATH_ENV },
    ...over,
  });

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "odpm-"));
    sink = fakeSink();
  });

  afterAll(async () => {
    const K = instanceKey(dataDir);
    if (strategy === "systemd") {
      await new Promise<void>((r) => execFile("systemctl", ["stop", `opendots-${K}.slice`], () => r()));
    }
    if (strategy === "cgroup") {
      const self = /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1] ?? "";
      await cgroupRemove(path.posix.join("/sys/fs/cgroup", self, `opendots-${K}`)).catch(() => {});
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  it("探测到指定的方案", async () => {
    expect(await make().strategy()).toBe(strategy);
  });

  it("标准输入输出、退出码，以及 process.started / process.exited", async () => {
    const pm = make();
    const child = await pm.spawn(spec(["-c", 'read x; echo "got:$x"; echo oops >&2; exit 3']));
    const io = collect(child);
    child.write("hello\n");
    const st = await child.exited;
    expect(st).toEqual({ code: 3, signal: null });
    expect(io.out()).toBe("got:hello\n");
    expect(io.err()).toBe("oops\n");

    const started = sink.commands.find((c) => c.commandId === `cmd:proc:${child.processId}:started`)!;
    expect(started.actor).toBe("process");
    expect(started.body).toMatchObject({
      type: "process.started",
      payload: { processId: child.processId, ownerKind: "agent", ownerId: "ag_test", agentId: "ag_test", generation: 1, pid: child.pid },
    });
    if (started.body.type !== "process.started") throw new Error();
    expect(started.body.payload.commandLine).toBe(`/bin/sh -c 'read x; echo "got:$x"; echo oops >&2; exit 3'`);
    expect(started.body.payload.container).toMatch(strategy === "pgroup" ? /^pgid:\d+$/ : /^cgroup:\/sys\/fs\/cgroup\//);
    expect(started.body.payload.startedAtOs).toMatch(/^\d{4}-\d\d-\d\dT/);

    const exited = sink.commands.find((c) => c.commandId === `cmd:proc:${child.processId}:exited`)!;
    expect(exited.body).toEqual({
      type: "process.exited",
      payload: { processId: child.processId, exitCode: 3, signal: null, terminateReason: null },
    });
    expect(sink.commands.indexOf(started)).toBeLessThan(sink.commands.indexOf(exited));
  });

  it("子进程拿到的环境变量和 spec 完全一样", async () => {
    const pm = make();
    const child = await pm.spawn(spec([], { command: "env", env: { PATH: PATH_ENV, FOO: "bar baz", PWD: "/somewhere" } }));
    const io = collect(child);
    await child.exited;
    expect(io.out().trim().split("\n").sort()).toEqual(["FOO=bar baz", `PATH=${PATH_ENV}`, "PWD=/somewhere"]);
  });

  it("结束整棵进程树：后台进程、另开会话的进程" + (strategy === "pgroup" ? "" : "、父进程已退出的孤儿"), async () => {
    const pm = make();
    const script =
      strategy === "pgroup"
        ? 'sleep 300 & a=$!; setsid sleep 301 & b=$!; echo "pids $a $b"; wait'
        : 'sleep 300 & a=$!; setsid sleep 301 & b=$!; c=$(sh -c \'setsid sleep 302 >/dev/null 2>&1 & echo $!\'); echo "pids $a $b $c"; wait';
    const child = await pm.spawn(spec(["-c", script]));
    const m = await waitLine(child, /pids ([\d ]+)\n/);
    const pids = [child.pid, ...m[1]!.trim().split(" ").map(Number)];
    expect(pids.every(alive)).toBe(true);
    await pm.terminate(child.processId, "stop");
    expect(pids.filter(alive)).toEqual([]);
    expect(await child.exited).toEqual({ code: null, signal: "SIGKILL" });
    const exited = sink.commands.find((c) => c.commandId === `cmd:proc:${child.processId}:exited`)!;
    expect(exited.body).toMatchObject({ payload: { exitCode: null, signal: "SIGKILL", terminateReason: "stop" } });
    // 再结束一次没有影响。
    await pm.terminate(child.processId, "stop");
  });

  it("根进程自己退出时，剩下的后代也被结束，之后 exited 才 resolve", async () => {
    const pm = make();
    const script = strategy === "pgroup" ? "sleep 303 & echo $!; exit 0" : "setsid sleep 303 & echo $!; exit 0";
    const child = await pm.spawn(spec(["-c", script]));
    const m = await waitLine(child, /(\d+)\n/);
    const leftover = Number(m[1]);
    expect(await child.exited).toEqual({ code: 0, signal: null });
    expect(alive(leftover)).toBe(false);
    const exited = sink.commands.find((c) => c.commandId === `cmd:proc:${child.processId}:exited`)!;
    expect(exited.body).toMatchObject({ payload: { exitCode: 0, terminateReason: null } });
  });

  it("terminateOwner 结束 Agent 名下的进程和它的项目检查，不碰别人的", async () => {
    const pm = make();
    const long = ["-c", "echo up; exec sleep 300"];
    const a1 = await pm.spawn(spec(long, { owner: { kind: "agent", id: "ag_a" }, agentId: "ag_a" }));
    const a2 = await pm.spawn(spec(long, { owner: { kind: "check_run", id: "chk_1" }, agentId: "ag_a" }));
    const ws = await pm.spawn(spec(long, { owner: { kind: "workspace", id: "ws_1" }, agentId: "ag_a" }));
    const b = await pm.spawn(spec(long, { owner: { kind: "agent", id: "ag_b" }, agentId: "ag_b" }));
    await Promise.all([a1, a2, ws, b].map((c) => waitLine(c, /up\n/)));
    const ids = await pm.terminateOwner("agent", "ag_a", "stop");
    expect(ids.sort()).toEqual([a1.processId, a2.processId].sort());
    expect(alive(a1.pid) || alive(a2.pid)).toBe(false);
    expect(alive(ws.pid) && alive(b.pid)).toBe(true);
    expect(await pm.terminateOwner("workspace", "ws_1", "check_timeout")).toEqual([ws.processId]);
    await pm.terminate(b.processId, "idle_close");
    expect(alive(b.pid)).toBe(false);
  });

  it("找不到命令时直接拒绝，不登记", async () => {
    const pm = make();
    const before = sink.commands.length;
    await expect(pm.spawn(spec([], { command: "definitely-not-a-command-xyz" }))).rejects.toBeInstanceOf(CommandNotFoundError);
    expect(sink.commands.length).toBe(before);
  });

  it("process.started 被拒绝时结束进程并报错", async () => {
    const s = fakeSink((c) => (c.body.type === "process.started" ? "不行" : null));
    const pm = make(s);
    await expect(pm.spawn(spec(["-c", "exec sleep 300"]))).rejects.toThrow(/不行/);
    const started = s.commands.find((c) => c.body.type === "process.started")!;
    if (started.body.type !== "process.started") throw new Error();
    expect(alive(started.body.payload.pid)).toBe(false);
    expect(s.commands.some((c) => c.body.type === "process.exited")).toBe(false);
  });

  it("重启清理：按记录结束残留的进程树", async () => {
    const s = fakeSink();
    const crashed = make(s);
    const script = strategy === "pgroup" ? "sleep 305 & echo $!; wait" : "setsid sleep 305 & echo $!; wait";
    const child = await crashed.spawn(spec(["-c", script]));
    const m = await waitLine(child, /(\d+)\n/);
    const pids = [child.pid, Number(m[1])];
    const rec = startedRecord(s.commands.find((c) => c.body.type === "process.started")!);

    // 新的管理器（模拟重启）只知道记录。
    const fresh = make(fakeSink());
    const cleaned = await fresh.cleanupLeftovers([rec]);
    expect(cleaned).toEqual([rec.id]);
    expect(pids.filter(alive)).toEqual([]);
    await child.exited;
  });

  it.runIf(strategy === "pgroup")("重启清理（进程组）：启动时间对不上的不动", async () => {
    const pm = make();
    const child = await pm.spawn(spec(["-c", "echo up; exec sleep 306"]));
    await waitLine(child, /up\n/);
    const rec = startedRecord(sink.commands.find((c) => c.commandId === `cmd:proc:${child.processId}:started`)!);
    const fresh = make(fakeSink());
    expect(await fresh.cleanupLeftovers([{ ...rec, startedAtOs: "2000-01-01T00:00:00.000Z" }])).toEqual([rec.id]);
    expect(alive(child.pid)).toBe(true);
    await pm.terminate(child.processId, "stop");
  });

  it.runIf(strategy !== "pgroup")("重启清理：没有记录的残留容器也清掉；cgroup 已经空了的记录直接算清理完", async () => {
    const s = fakeSink();
    const crashed = make(s);
    const child = await crashed.spawn(spec(["-c", "setsid sleep 307 & echo $!; wait"]));
    const m = await waitLine(child, /(\d+)\n/);
    const pids = [child.pid, Number(m[1])];
    const fresh = make(fakeSink());
    const stale: ManagedProcess = {
      ...startedRecord(s.commands.find((c) => c.body.type === "process.started")!),
      id: "prc_stale",
      container: `cgroup:/sys/fs/cgroup/opendots-does-not-exist/x`,
    };
    expect(await fresh.cleanupLeftovers([stale])).toEqual(["prc_stale"]);
    expect(pids.filter(alive)).toEqual([]);
    await child.exited;
  });

  it("runPlatform：输入、输出、退出码；不登记", async () => {
    const pm = make();
    const before = sink.commands.length;
    const r = await pm.runPlatform("sh", ["-c", "cat; echo done; echo e >&2; exit 4"], { cwd: dataDir, env: { PATH: PATH_ENV }, input: "in\n" });
    expect(r).toEqual({ code: 4, stdout: "in\ndone\n", stderr: "e\n" });
    expect(sink.commands.length).toBe(before);
    const git = await pm.runPlatform("git", ["--version"], { cwd: dataDir, env: { PATH: PATH_ENV } });
    expect(git.code).toBe(0);
    expect(git.stdout).toMatch(/^git version/);
  });

  it("runPlatform：超时和取消时结束进程树", async () => {
    const pm = make();
    const fifo = path.join(dataDir, `fifo-${randomUUID()}`);
    execFileSync("mkfifo", [fifo]);
    const p = pm.runPlatform("sh", ["-c", `setsid sleep 308 & echo $! > ${fifo}; wait`], { cwd: dataDir, env: { PATH: PATH_ENV }, timeoutMs: 300 });
    const leftover = Number((await readFile(fifo, "utf8")).trim());
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PlatformCommandError);
    expect((e as PlatformCommandError).kind).toBe("timeout");
    // 父进程还在时，进程组方案也能顺着父进程号找到另开会话的后代。
    expect(alive(leftover)).toBe(false);

    const ac = new AbortController();
    const fifo2 = path.join(dataDir, `fifo-${randomUUID()}`);
    execFileSync("mkfifo", [fifo2]);
    const p2 = pm.runPlatform("sh", ["-c", `echo $$ > ${fifo2}; exec sleep 309`], { cwd: dataDir, env: { PATH: PATH_ENV }, signal: ac.signal });
    const pid2 = Number((await readFile(fifo2, "utf8")).trim());
    ac.abort();
    await expect(p2).rejects.toMatchObject({ kind: "aborted" });
    expect(alive(pid2)).toBe(false);
  });

  it.runIf(strategy !== "pgroup")("cleanupPlatformContainer 结束平台容器里的所有进程，确认之后返回 true", async () => {
    const pm = make();
    const fifo = path.join(dataDir, `fifo-${randomUUID()}`);
    execFileSync("mkfifo", [fifo]);
    const p = pm.runPlatform("sh", ["-c", `echo $$ > ${fifo}; exec sleep 310`], { cwd: dataDir, env: { PATH: PATH_ENV } });
    const pid = Number((await readFile(fifo, "utf8")).trim());
    expect(alive(pid)).toBe(true);
    expect(await pm.cleanupPlatformContainer()).toBe(true);
    expect(alive(pid)).toBe(false);
    expect((await p).code).toBe(null);
  });

  it.runIf(strategy === "pgroup")("进程组方式下 cleanupPlatformContainer 确认不了平台的 git 都已结束：返回 false", async () => {
    expect(await make().cleanupPlatformContainer()).toBe(false);
  });

  it.runIf(strategy !== "pgroup")("releaseInstance：进程都结束后收掉本实例的空容器；还有进程时不动", async () => {
    // 用单独的数据目录（单独的实例），不影响这一组别的用例。
    const own = await mkdtemp(path.join(tmpdir(), "odpm-rel-"));
    try {
      const pm = createProcessManager({
        sink,
        ids: { newId: (k) => (k === "process" ? `prc_${randomUUID()}` : `x_${randomUUID()}`) },
        clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
        platform: "linux",
        paths: makePaths(own),
        logger: { warn: () => {}, error: (m, meta) => console.error(m, meta) },
        linux: { force: strategy },
      });
      const child = await pm.spawn(spec(["-c", "exec sleep 311"], { cwd: own }));
      const container = sink.commands.find((c) => c.commandId === `cmd:proc:${child.processId}:started`)!;
      if (container.body.type !== "process.started") throw new Error();
      const scopeDir = container.body.payload.container.slice("cgroup:".length);
      // systemd：…/opendots-K.slice/opendots-K-prc_….scope；自建：…/opendots-K/prc_…
      const instanceDir = path.posix.dirname(scopeDir);
      expect(path.posix.basename(instanceDir)).toMatch(new RegExp(`^opendots-${instanceKey(own)}(\\.slice)?$`));

      // 还有进程：不动。
      await pm.releaseInstance?.();
      expect(existsSync(instanceDir)).toBe(true);
      expect(alive(child.pid)).toBe(true);

      await pm.terminate(child.processId, "stop");
      await pm.releaseInstance?.();
      expect(existsSync(instanceDir)).toBe(false);
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  });
});
