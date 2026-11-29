// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 的检测经进程管理器起（m6-checks F11、m6-spec 4.5）：app.ts 给 Codex 驱动接上 managedProbeSpawn 以后，
// `codex --version`、`codex login status`、短命的 app-server 都登记成 owner_kind=runtime、owner 是 rt:codex 的进程，
// 放进自己的容器（Linux 上用进程组方式，不碰 systemd；Windows 上进 odjob 的 Job，带 windowsHide）。
// 静默（quiesce、stop）管得到 Codex 的检测（对抗审查 P1）：当前一步的进程被结束以后，probeCodex 不能再起下一步。
// 真起进程：假的 codex 是一个 sh 脚本，记下每次的参数；不联网、不调模型。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CODEX_RUNTIME_ID } from "@opendots/contracts";
import { createOpenDots, type OpenDots } from "../app.ts";
import { createProcessManager } from "../process/index.ts";
import type { ManagedChild, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { closableProbeProcesses, ProbesClosedError } from "./probe-spawn.ts";

const dirs: string[] = [];
const apps: OpenDots[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * 假的 codex：记下参数；--version、login status 照真的格式回；app-server 马上退出（模型列表读不到，检测照样有结果）。
 * hangLogin 时 login status 一直不回（exec sleep，和 sh 同一个进程组）。
 */
function fakeCodex(root: string, o: { hangLogin?: boolean } = {}): { bin: string; log: string } {
  const bin = join(root, "bin", "codex");
  const log = join(root, "codex-calls.log");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      'case "$1" in',
      '  --version) echo "codex-cli 0.169.0" ;;',
      o.hangLogin ? "  login) exec sleep 300 ;;" : '  login) echo "Logged in using ChatGPT" ;;',
      "  *) exit 3 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return { bin, log };
}

function waitFor(a: OpenDots, what: string, cond: () => boolean, ms = 20_000): Promise<void> {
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

function openApp(root: string, codexBin: string): OpenDots {
  const a = createOpenDots({
    dataDir: join(root, "data"),
    masterKeyFile: join(root, "keys", "master.key"),
    port: null,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home") },
    logger: { info() {}, warn() {}, error() {} },
    watchdog: false,
    // 不换驱动：用真的 createCodexDriver，只把 codex 换成假的脚本
    codexBinary: codexBin,
    fetch: (() => Promise.reject(new Error("测试里不连网"))) as typeof globalThis.fetch,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
  });
  apps.push(a);
  return a;
}

const codexProcs = (a: OpenDots) => a.store.find("processes", {}).filter((p) => p.ownerKind === "runtime" && p.ownerId === CODEX_RUNTIME_ID);

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === "win32")("Codex 的检测经进程管理器起（m6-checks F11）", () => {
  it("login status 挂着时静默：当前一步结束，之后没有 running 的 rt:codex 进程，也不再起 app-server（审查 P1）", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-codex-probe-q-")));
    dirs.push(root);
    mkdirSync(join(root, "home"), { recursive: true });
    const codex = fakeCodex(root, { hangLogin: true });
    const a = openApp(root, codex.bin);
    await a.start();
    await waitFor(a, "login status 跑起来", () => codexProcs(a).some((p) => p.status === "running" && p.commandLine.includes("login")));
    const login = codexProcs(a).find((p) => p.status === "running")!;
    const pgid = Number(login.container.slice("pgid:".length));
    expect(groupAlive(pgid)).toBe(true);

    const t0 = Date.now();
    await a.quiesce();
    // 不等 login status 的 20 秒超时
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(codexProcs(a).filter((p) => p.status === "running")).toEqual([]);
    expect(groupAlive(pgid)).toBe(false);
    const after = codexProcs(a).length;
    const calls = readFileSync(codex.log, "utf8").trim().split("\n");
    expect(calls.some((c) => c.startsWith("app-server"))).toBe(false);
    // 静默以后再等一会儿：没有新起的检测进程（记录数、调用记录都不变）
    await new Promise((r) => setTimeout(r, 1500));
    expect(codexProcs(a).length).toBe(after);
    expect(readFileSync(codex.log, "utf8").trim().split("\n")).toEqual(calls);
  }, 60_000);

  it("启动时的检测：每个检测进程都登记成 rt:codex 的 runtime 进程、在自己的进程组里，跑完记为 exited", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-codex-probe-")));
    dirs.push(root);
    mkdirSync(join(root, "home"), { recursive: true });
    const codex = fakeCodex(root);
    const a = openApp(root, codex.bin);
    await a.start();
    await waitFor(a, "Codex 的检测跑完", () => a.store.system()?.codex.version === "0.169.0");

    const calls = readFileSync(codex.log, "utf8").trim().split("\n");
    expect(calls).toContain("--version");
    expect(calls.some((c) => c.startsWith("login status"))).toBe(true);
    expect(calls.some((c) => c.startsWith("app-server"))).toBe(true);

    const probes = a.store.find("processes", {}).filter((p) => p.ownerKind === "runtime" && p.ownerId === CODEX_RUNTIME_ID);
    // 每次调用 codex 都是一个登记过的进程（不是直接 spawn 的）
    expect(probes.length).toBe(calls.length);
    for (const p of probes) {
      expect(p).toMatchObject({ ownerKind: "runtime", ownerId: CODEX_RUNTIME_ID, agentId: null });
      expect(p.container).toMatch(/^pgid:\d+$/);
    }
    await waitFor(a, "检测进程都结束", () =>
      a.store.find("processes", {}).filter((p) => p.ownerId === CODEX_RUNTIME_ID).every((p) => p.status === "exited"),
    );
  }, 60_000);
});

describe("closableProbeProcesses", () => {
  function fakePm() {
    const specs: SpawnSpec[] = [];
    const terminated: string[] = [];
    const exits = new Map<string, () => void>();
    let n = 0;
    let gate: Promise<void> = Promise.resolve();
    const pm: ProcessManager = {
      async spawn(spec) {
        specs.push(spec);
        await gate;
        const id = `prc_${++n}`;
        let exit!: () => void;
        const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (exit = () => r({ code: null, signal: "SIGTERM" })));
        exits.set(id, exit);
        const child: ManagedChild = { processId: id, pid: 1000 + n, write() {}, closeStdin() {}, onStdout() {}, onStderr() {}, exited };
        return child;
      },
      async terminate(id) {
        terminated.push(id);
        exits.get(id)?.();
      },
    };
    return { pm, specs, terminated, hold: (p: Promise<void>) => (gate = p) };
  }
  const spec: SpawnSpec = { machine: { kind: "local" }, owner: { kind: "runtime", id: CODEX_RUNTIME_ID }, agentId: null, generation: 0, command: "codex", args: [], cwd: "/tmp", env: {} };

  it("关上以前照常起；关上时结束在跑的；之后一律报 ProbesClosedError，不再交给进程管理器", async () => {
    const f = fakePm();
    const c = closableProbeProcesses(f.pm);
    const one = await c.processes.spawn(spec);
    await c.close();
    expect(f.terminated).toEqual([one.processId]);
    await expect(c.processes.spawn(spec)).rejects.toBeInstanceOf(ProbesClosedError);
    expect(f.specs).toHaveLength(1);
    await c.close();
    expect(f.terminated).toEqual([one.processId]);
  });

  it("正在起的：close 等它起好再结束它；已经退出的不再结束", async () => {
    const f = fakePm();
    const c = closableProbeProcesses(f.pm);
    const done = await c.processes.spawn(spec);
    await f.pm.terminate(done.processId, "stop");
    await done.exited;
    let release!: () => void;
    f.hold(new Promise<void>((r) => (release = r)));
    const starting = c.processes.spawn(spec);
    const closing = c.close();
    release();
    const child = await starting;
    await closing;
    expect(f.terminated).toEqual([done.processId, child.processId]);
  });
});
