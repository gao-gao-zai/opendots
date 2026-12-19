// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { commandArgv, createCommandRunner, type CommandRunner } from "../src/commands.ts";
import * as proctable from "../../server/src/process/proctable.ts";
import type { ToolHostConfig } from "../src/protocol.ts";

const roots: string[] = [];
const runners: CommandRunner[] = [];

async function setup(overrides: Partial<ToolHostConfig> = {}): Promise<{ config: ToolHostConfig; runner: CommandRunner; base: string }> {
  const base = await mkdtemp(path.join(tmpdir(), "builtin-commands-"));
  roots.push(base);
  const root = path.join(base, "work");
  const tmp = path.join(base, "private");
  const output = path.join(tmp, "output");
  await Promise.all([mkdir(root), mkdir(output, { recursive: true })]);
  const config: ToolHostConfig = {
    root, tmpDir: tmp, outputDir: output, preset: "workspace_write", sandboxed: false, network: false,
    denyRead: [], denyWrite: [], env: { PATH: "/usr/bin:/bin", HOME: root }, commandTimeoutMs: 3000,
    maxOutputBytes: 1024 * 1024, ...overrides,
  };
  const runner = createCommandRunner(config);
  runners.push(runner);
  return { config, runner, base };
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
const node = (code: string): string => `${quote(process.execPath)} -e ${quote(code)}`;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function exists(file: string): Promise<boolean> { try { await stat(file); return true; } catch { return false; } }
async function until(predicate: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 3000;
  while (!(await predicate())) {
    if (Date.now() >= end) throw new Error("condition timeout");
    await wait(10);
  }
}
async function isAlive(pid: number): Promise<boolean> {
  try {
    const text = await readFile(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(text.slice(text.lastIndexOf(")") + 2, text.lastIndexOf(")") + 3));
  } catch { return false; }
}

describe.skipIf(process.platform === "win32")("command runner POSIX", () => {
  it("captures stdout and stderr, keeps exit code and writes exclusive private output", async () => {
    const { runner } = await setup();
    const result = await runner.run({ command: "printf hello; printf problem >&2; exit 7" });
    expect(result.exitCode).toBe(7);
    expect(result.reason).toBe("completed");
    expect(result.treeCleaned).toBe(true);
    expect(result.output).toContain("hello");
    expect(result.output).toContain("problem");
    expect(await readFile(result.outputFile, "utf8")).toBe(result.output);
    expect((await stat(result.outputFile)).mode & 0o777).toBe(0o600);
    const again = await runner.run({ command: "printf next" });
    expect(again.outputFile).not.toBe(result.outputFile);
    expect(await readFile(result.outputFile, "utf8")).toBe(result.output);
  });

  it("does not inherit the parent environment and supplies only the private temporary directory", async () => {
    const { runner, config } = await setup();
    const prior = process.env.BUILTIN_TEST_SECRET;
    process.env.BUILTIN_TEST_SECRET = "must-not-reach-child";
    try {
      const result = await runner.run({ command: node("require('node:fs').writeSync(1,JSON.stringify({secret:process.env.BUILTIN_TEST_SECRET??null,tmp:process.env.TMPDIR,home:process.env.HOME}))") });
      expect(JSON.parse(result.output)).toEqual({ secret: null, tmp: config.tmpDir, home: config.root });
    } finally {
      if (prior === undefined) delete process.env.BUILTIN_TEST_SECRET;
      else process.env.BUILTIN_TEST_SECRET = prior;
    }
  });

  it("closes stdin so an attempted read finishes at EOF", async () => {
    const { runner } = await setup();
    const result = await runner.run({ command: node("process.stdin.resume();process.stdin.on('end',()=>require('node:fs').writeSync(1,'eof'))") });
    expect(result.output).toBe("eof");
    expect(result.reason).toBe("completed");
  });

  it("keeps a bounded UTF-8 head and tail with full output in the private file", async () => {
    const { runner } = await setup();
    const result = await runner.run({ command: node("require('node:fs').writeSync(1,'开头'+ '中🙂'.repeat(20000)+'末尾')") });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(32 * 1024);
    expect(result.output.startsWith("开头")).toBe(true);
    expect(result.output.endsWith("末尾")).toBe(true);
    expect(result.output).not.toContain("�");
    expect((await readFile(result.outputFile, "utf8")).length).toBeGreaterThan(result.output.length);
  });

  it("also bounds the decoded size of output containing invalid UTF-8", async () => {
    const { runner } = await setup();
    const result = await runner.run({ command: node("require('node:fs').writeSync(1,Buffer.alloc(50000,255))") });
    expect(result.reason).toBe("completed");
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(32 * 1024);
    expect((await stat(result.outputFile)).size).toBe(50000);
  });

  it("omits an incomplete model character when the disk byte limit splits UTF-8", async () => {
    const { runner } = await setup({ maxOutputBytes: 5 });
    const result = await runner.run({ command: node("require('node:fs').writeSync(1,'🙂🙂')") });
    expect(result.reason).toBe("output_limit");
    expect(result.output).toBe("🙂");
    expect((await stat(result.outputFile)).size).toBe(5);
  });

  it("enforces the total output limit before resolving", async () => {
    const { runner } = await setup({ maxOutputBytes: 8192 });
    const result = await runner.run({ command: node("setInterval(()=>require('node:fs').writeSync(1,'x'.repeat(65536)),1)") });
    expect(result.reason).toBe("output_limit");
    expect(result.truncated).toBe(true);
    expect((await stat(result.outputFile)).size).toBe(8192);
    expect(result.treeCleaned).toBe(true);
  });

  it("kills the root and its children on timeout", async () => {
    const { runner, config } = await setup();
    const pidFile = path.join(config.root, "child.pid");
    const result = await runner.run({ command: `sleep 60 & printf '%s' "$!" > ${quote(pidFile)}; wait`, timeoutMs: 100 });
    expect(result.reason).toBe("timeout");
    if (process.platform === "linux") expect(await isAlive(Number(await readFile(pidFile, "utf8")))).toBe(false);
  });

  it("cancels a command and waits until the descendant is gone", async () => {
    const { runner, config } = await setup();
    const pidFile = path.join(config.root, "cancel.pid");
    const abort = new AbortController();
    const pending = runner.run({ command: `sleep 60 & printf '%s' "$!" > ${quote(pidFile)}; wait` }, abort.signal);
    await until(() => exists(pidFile));
    const pid = Number(await readFile(pidFile, "utf8"));
    abort.abort();
    expect((await pending).reason).toBe("cancelled");
    if (process.platform === "linux") expect(await isAlive(pid)).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("does not drain stale polling ticks before the final process check", async () => {
    const { runner } = await setup({ commandTimeoutMs: 10000 });
    const table = proctable.linuxProcTable();
    const list = vi.spyOn(table, "list");
    const make = vi.spyOn(proctable, "linuxProcTable").mockReturnValue(table);
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      const task = runner.run({ command: "sleep 0.35" });
      await until(() => Promise.resolve(intervals.mock.calls.some(([, ms]) => ms === 25)));
      const timer = intervals.mock.calls.find(([, ms]) => ms === 25)!;
      const tick = timer[0] as () => void;
      const before = list.mock.calls.length;
      for (let i = 0; i < 100; i++) tick();
      expect((await task).reason).toBe("completed");
      const scans = list.mock.calls.length - before;
      expect(scans).toBeGreaterThanOrEqual(2);
      expect(scans).toBeLessThan(100);
    } finally {
      intervals.mockRestore();
      make.mockRestore();
      list.mockRestore();
    }
  });

  it("ends background children even when the root shell exits normally", async () => {
    const { runner, config } = await setup();
    const pidFile = path.join(config.root, "background.pid");
    const result = await runner.run({ command: `sleep 60 & printf '%s' "$!" > ${quote(pidFile)}; exit 0` });
    expect(result.reason).toBe("completed");
    expect(result.exitCode).toBe(0);
    if (process.platform === "linux") expect(await isAlive(Number(await readFile(pidFile, "utf8")))).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("finds a detached orphan through the per-command marker", async () => {
    const { runner, config } = await setup();
    const pidFile = path.join(config.root, "detached.pid");
    const code = `const cp=require('node:child_process');const fs=require('node:fs');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref()`;
    const result = await runner.run({ command: node(code) });
    expect(result.reason).toBe("completed");
    expect(await isAlive(Number(await readFile(pidFile, "utf8")))).toBe(false);
  });

  it("close cancels active work and rejects later calls", async () => {
    const { runner, config } = await setup();
    const pidFile = path.join(config.root, "close.pid");
    const pending = runner.run({ command: `sleep 60 & printf '%s' "$!" > ${quote(pidFile)}; wait` });
    await until(() => exists(pidFile));
    await runner.close();
    expect((await pending).reason).toBe("cancelled");
    await expect(runner.run({ command: "true" })).rejects.toMatchObject({ code: "closed" });
  });

  it.skipIf(process.platform !== "linux")("retains a cleanup failure after its active call has ended", async () => {
    const { runner, config } = await setup();
    const pidFile = path.join(config.root, "cleanup-failure.pid");
    const abort = new AbortController();
    const realKill = process.kill.bind(process);
    const pending = runner.run({ command: `sleep 60 & printf '%s %s' "$$" "$!" > ${quote(pidFile)}; wait` }, abort.signal);
    const pids: number[] = [];
    let restore: (() => void) | undefined;
    try {
      await until(() => exists(pidFile));
      pids.push(...(await readFile(pidFile, "utf8")).split(" ").map(Number));
      const child = pids[1]!;
      const denied = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === child && signal === "SIGKILL") throw Object.assign(new Error("controlled EPERM"), { code: "EPERM" });
        return realKill(pid, signal);
      });
      restore = () => denied.mockRestore();
      abort.abort();
      const failure = await pending.catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "cleanup_failed" });
      // 当前调用已离开 active；拒绝新命令及重复关闭仍须返回同一个失败。
      await expect(runner.run({ command: "touch should-not-start" })).rejects.toBe(failure);
      await expect(runner.close()).rejects.toBe(failure);
      await expect(runner.close()).rejects.toBe(failure);
      expect(await exists(path.join(config.root, "should-not-start"))).toBe(false);
    } finally {
      restore?.();
      abort.abort();
      await pending.catch(() => {});
      for (const pid of pids) {
        try { realKill(pid, "SIGKILL"); } catch (error) {
          expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
        }
      }
      await until(async () => (await Promise.all(pids.map(isAlive))).every((alive) => !alive));
      // 这个执行器按契约永久保留失败；测试自行确认并清理了真实进程。
      runners.splice(runners.indexOf(runner), 1);
    }
  });

  it("does not start work for a signal already cancelled", async () => {
    const { runner, config } = await setup();
    const abort = AbortSignal.abort();
    const result = await runner.run({ command: "touch should-not-exist" }, abort);
    expect(result).toMatchObject({ reason: "cancelled", treeCleaned: true, exitCode: null, output: "", outputBytes: 0 });
    expect((await stat(result.outputFile)).size).toBe(0);
    expect(await exists(path.join(config.root, "should-not-exist"))).toBe(false);
  });

  it("uses the canonical requested cwd and defaults to the configured root", async () => {
    const { runner, config } = await setup();
    await mkdir(path.join(config.root, "nested"));
    expect((await runner.run({ command: "pwd" })).output.trim()).toBe(config.root);
    expect((await runner.run({ command: "pwd", cwd: "nested" })).output.trim()).toBe(path.join(config.root, "nested"));
  });

  it("rejects a command cwd that traverses a symlink outside its writable roots", async () => {
    const { runner, config, base } = await setup();
    const outside = path.join(base, "elsewhere");
    await mkdir(outside);
    await symlink(outside, path.join(config.root, "escape"));
    await expect(runner.run({ command: "true", cwd: "escape" })).rejects.toMatchObject({ code: "path_denied" });
  });

  it("rejects protected cwd including a protected directory reached by an alias", async () => {
    const { config, base } = await setup({ preset: "full_access" });
    const protectedDir = path.join(base, "protected");
    await mkdir(protectedDir);
    await symlink(protectedDir, path.join(config.root, "alias"));
    config.denyWrite = [protectedDir];
    const runner = createCommandRunner(config);
    runners.push(runner);
    await expect(runner.run({ command: "true", cwd: "alias" })).rejects.toMatchObject({ code: "path_denied" });
  });

  it("rejects an output directory that aliases a location outside private tmp", async () => {
    const { config, base } = await setup();
    const elsewhere = path.join(base, "out");
    await mkdir(elsewhere);
    const alias = path.join(config.tmpDir, "alias");
    await symlink(elsewhere, alias);
    config.outputDir = alias;
    const runner = createCommandRunner(config);
    runners.push(runner);
    await expect(runner.run({ command: "true" })).rejects.toMatchObject({ code: "path_denied" });
  });

  it("rechecks output directory symlinks even when they point within private tmp", async () => {
    const { runner, config } = await setup();
    await rm(config.outputDir, { recursive: true });
    const elsewhere = path.join(config.tmpDir, "real-output");
    await mkdir(elsewhere);
    await symlink(elsewhere, config.outputDir);
    await expect(runner.run({ command: "true" })).rejects.toMatchObject({ code: "path_denied" });
  });

  it("does not permit per-call timeout to exceed the configured ceiling", async () => {
    const { runner } = await setup({ commandTimeoutMs: 100 });
    await expect(runner.run({ command: "true", timeoutMs: 101 })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(runner.run({ command: "true", timeoutMs: 600001 })).rejects.toMatchObject({ code: "invalid_params" });
  });

  it("defaults to 120 seconds within the configured ceiling and accepts an explicit longer timeout", async () => {
    const { runner } = await setup({ commandTimeoutMs: 600000 });
    const { runner: shorter } = await setup({ commandTimeoutMs: 1000 });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await runner.run({ command: "true" });
      expect(timers).toHaveBeenCalledWith(expect.any(Function), 120000);
      timers.mockClear();
      await runner.run({ command: "true", timeoutMs: 300000 });
      expect(timers).toHaveBeenCalledWith(expect.any(Function), 300000);
      timers.mockClear();
      await shorter.run({ command: "true" });
      expect(timers).toHaveBeenCalledWith(expect.any(Function), 1000);
    } finally { timers.mockRestore(); }
  });
});

describe("Windows command plan", () => {
  it("requires odjob and builds a noninteractive PowerShell command with the configured system root", async () => {
    const { config } = await setup();
    const isolated = commandArgv({ ...config, privateWindowsPaths: true, odjobPath: "C:\\OpenDots\\odjob.exe" }, "git --version", "win32");
    expect(isolated.at(-1)).toContain("-Root ([Environment]::CurrentDirectory)");
    expect(isolated.at(-1)).toMatch(/Set-Location -LiteralPath 'OD:\\' -ErrorAction Stop; git --version$/);
    expect(() => commandArgv(config, "Get-Date", "win32")).toThrow(/odjob/);
    expect(commandArgv({ ...config, odjobPath: "C:\\OpenDots\\odjob.exe", env: { SystemRoot: "C:\\Windows" } }, "Get-Date", "win32")).toEqual([
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "Get-Date",
    ]);
  });
});
