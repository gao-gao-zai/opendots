// SPDX-License-Identifier: GPL-3.0-or-later
// 检测进程经进程管理器起（第 15 节第 15 条）：登记成 owner_kind=runtime 的进程、放进自己的容器；平台检测时崩溃，
// 重启时按记录结束整组（连智能体自己起的子进程），检测的临时目录也删掉。中止信号一来立刻结束检测进程。
// 真起进程（进程组方式，不碰 systemd），不联网、不调模型；"智能体"是一个起了 sleep、从不回 initialize 的 node 脚本。
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeAcpRuntime, ProbeAbortedError, type AcpProbeDeps, type ProbeChild } from "@opendots/adapter-acp";
import { AgentRuntime, type ManagedChild, type ProcessManager, type SpawnSpec } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "../app.ts";
import { createProcessManager } from "../process/index.ts";
import { CommandNotFoundError } from "../process/resolve.ts";
import { managedProbeSpawn } from "./probe-spawn.ts";

const dirs: string[] = [];
const apps: OpenDots[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NOW = "2026-11-18T00:00:00.000Z";

/** 起一个 sleep（同一个进程组），然后什么都不回。 */
function hangingAgent(root: string): string {
  const file = join(root, "hang-agent.cjs");
  writeFileSync(file, `require("node:child_process").spawn("sleep", ["300"], { stdio: "ignore" });\nsetInterval(() => {}, 1e9);\n`);
  return file;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitForEvent(a: OpenDots, what: string, cond: () => boolean, ms = 20_000): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`等不到：${what}`));
    }, ms);
    const off = a.bus.subscribe(() => {
      if (!cond()) return;
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

function open(root: string, probeAcp: (deps: AcpProbeDeps) => ReturnType<typeof probeAcpRuntime>): OpenDots {
  const a = createOpenDots({
    dataDir: join(root, "data"),
    masterKeyFile: join(root, "keys", "master.key"),
    port: null,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home") },
    logger: { info() {}, warn() {}, error() {} },
    watchdog: false,
    createDriver: () => ({}) as never,
    fetch: (() => Promise.reject(new Error("测试里不连网"))) as typeof globalThis.fetch,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    runtimeBindings: { probeAcpRuntime: probeAcp },
  });
  apps.push(a);
  return a;
}

describe.skipIf(process.platform === "win32")("检测进程经进程管理器起", () => {
  it("平台检测时崩溃：重启时按记录结束整组（连智能体起的 sleep），检测的临时目录删掉", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-probe-orphan-")));
    dirs.push(root);
    mkdirSync(join(root, "home"), { recursive: true });
    // 模拟崩溃：真的崩溃时没有人中止检测，这里把中止信号拿掉
    const a = open(root, (deps) => probeAcpRuntime({ ...deps, signal: undefined, probeTimeoutMs: 20_000 }));
    await a.start();
    const created = await a.run("user", {
      type: "runtime.create",
      payload: { kind: "acp", source: "local", name: "hang", launch: { command: process.execPath, args: [hangingAgent(root)] } },
    });
    expect(created.status).toBe("accepted");
    const { runtimeId } = (created as { result: { runtimeId: string } }).result;
    expect((await a.run("user", { type: "runtime.probe", payload: { runtimeId } })).status).toBe("accepted");
    const running = () => a.store.find("processes", { status: "running" }).filter((p) => p.ownerKind === "runtime");
    await waitForEvent(a, "检测进程登记上", () => running().length > 0);
    const rec = running()[0]!;
    expect(rec).toMatchObject({ ownerKind: "runtime", ownerId: runtimeId, agentId: null });
    expect(rec.container).toMatch(/^pgid:\d+$/);
    const pgid = Number(rec.container.slice("pgid:".length));
    expect(groupAlive(pgid)).toBe(true);
    const runs = join(a.paths.tmpDir, "runs");
    const probeDirs = readdirSync(runs);
    expect(probeDirs.length).toBeGreaterThan(0);

    await a.stop({ crash: true });
    // 崩溃后检测进程还活着（没人管）
    expect(groupAlive(pgid)).toBe(true);

    // 重启：上次没跑完的检测会重排，这次换成马上返回的假检测
    const b = open(root, async () => ({ state: "error", version: null, versionMessage: null, models: [], efforts: [], supportedLevels: [], capabilities: null, message: "假的" }));
    await b.start();
    expect(groupAlive(pgid)).toBe(false);
    expect(b.store.get("processes", rec.id)).toMatchObject({ status: "exited", terminateReason: "restart_cleanup" });
    for (const d of probeDirs) expect(existsSync(join(runs, d))).toBe(false);
  }, 60_000);

  it("中止信号一来立刻结束检测进程（整组），不等超时", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-probe-abort-")));
    dirs.push(root);
    const runtime = AgentRuntime.parse({
      id: "rt:acp:hang",
      kind: "acp",
      name: "hang",
      source: "local",
      enabled: true,
      accountId: "acc:acp:hang",
      launch: { command: process.execPath, args: [hangingAgent(root)] },
      status: { state: "unknown" },
      createdAt: NOW,
      updatedAt: NOW,
    });
    const spawned: { pid: number; exited: Promise<void> }[] = [];
    const ac = new AbortController();
    const probing = probeAcpRuntime({
      runtime,
      tmpRoot: root,
      probeEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      probeTimeoutMs: 60_000,
      signal: ac.signal,
      // 单独一个进程组；kill 结束整组
      probeSpawn: (command, args, opts): ProbeChild => {
        const c = nodeSpawn(command, args, { env: opts.env, cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
        c.stdin.on("error", () => {});
        spawned.push({ pid: c.pid!, exited: new Promise((r) => c.once("exit", () => r())) });
        // 进程起来了再中止
        c.once("spawn", () => ac.abort());
        return {
          stdout: c.stdout,
          stderr: c.stderr,
          stdin: c.stdin,
          on: c.on.bind(c) as ProbeChild["on"],
          kill: (sig) => {
            try {
              process.kill(-c.pid!, sig ?? "SIGTERM");
            } catch {
              // 已经结束
            }
          },
        };
      },
    });
    const t0 = Date.now();
    await expect(probing).rejects.toBeInstanceOf(ProbeAbortedError);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(spawned).toHaveLength(1);
    await spawned[0]!.exited;
    expect(groupAlive(spawned[0]!.pid)).toBe(false);
    // 检测自己的临时目录删掉了
    expect(readdirSync(root).filter((n) => n.startsWith("acp-probe-"))).toEqual([]);
  }, 30_000);
});

describe("managedProbeSpawn", () => {
  function fakePm(opts: { fail?: Error } = {}) {
    const specs: SpawnSpec[] = [];
    const terminated: string[] = [];
    const writes: string[] = [];
    let closed = 0;
    let stdout: ((s: string) => void) | null = null;
    let exit!: (v: { code: number | null; signal: string | null }) => void;
    const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (exit = r));
    let release!: () => void;
    const ready = new Promise<void>((r) => (release = r));
    const pm: ProcessManager = {
      async spawn(spec) {
        specs.push(spec);
        await ready;
        if (opts.fail) throw opts.fail;
        const child: ManagedChild = {
          processId: "prc_1",
          pid: 4242,
          write: (d) => writes.push(d),
          closeStdin: () => void (closed += 1),
          onStdout: (l) => void (stdout = l),
          onStderr() {},
          exited,
        };
        return child;
      },
      async terminate(id) {
        terminated.push(id);
      },
    };
    return { pm, specs, terminated, writes, closed: () => closed, emit: (s: string) => stdout?.(s), exit, release };
  }

  it("登记成 runtime 的进程；起好之前写的先排着；kill 结束整棵树；退出照转", async () => {
    const f = fakePm();
    const spawn = managedProbeSpawn(f.pm, "rt:acp:x", "/tmp/fallback");
    const child = spawn("dsh", ["--version"], { env: { PATH: "/bin" } });
    const got: string[] = [];
    const exits: (number | null)[] = [];
    child.stdout.on("data", (c) => got.push(String(c)));
    child.on("exit", (code) => exits.push(code));
    child.stdin.write("a\n");
    child.stdin.end();
    expect(f.specs).toEqual([{ machine: { kind: "local" }, owner: { kind: "runtime", id: "rt:acp:x" }, agentId: null, generation: 0, command: "dsh", args: ["--version"], cwd: "/tmp/fallback", env: { PATH: "/bin" } }]);
    f.release();
    await new Promise((r) => setImmediate(r));
    expect(f.writes).toEqual(["a\n"]);
    expect(f.closed()).toBe(1);
    f.emit("1.2.3\n");
    expect(got).toEqual(["1.2.3\n"]);
    child.kill("SIGTERM");
    await new Promise((r) => setImmediate(r));
    expect(f.terminated).toEqual(["prc_1"]);
    f.exit({ code: 0, signal: null });
    await new Promise((r) => setImmediate(r));
    expect(exits).toEqual([0]);
  });

  it("起好之前就 kill：起好后马上结束；找不到命令时报 error，带 ENOENT", async () => {
    const f = fakePm();
    const child = managedProbeSpawn(f.pm, "rt:acp:x", "/tmp/fallback")("dsh", [], { env: {}, cwd: "/tmp/cwd" });
    child.kill();
    f.release();
    await new Promise((r) => setImmediate(r));
    expect(f.specs[0]?.cwd).toBe("/tmp/cwd");
    expect(f.terminated).toEqual(["prc_1"]);

    const g = fakePm({ fail: new CommandNotFoundError("dsh") });
    const errs: (Error & { code?: string })[] = [];
    const c2 = managedProbeSpawn(g.pm, "rt:acp:x", "/tmp/fallback")("dsh", [], { env: {}, cwd: "/tmp" });
    c2.on("error", (e) => errs.push(e));
    g.release();
    await new Promise((r) => setImmediate(r));
    expect(errs).toHaveLength(1);
    expect(errs[0]?.code).toBe("ENOENT");
  });
});
