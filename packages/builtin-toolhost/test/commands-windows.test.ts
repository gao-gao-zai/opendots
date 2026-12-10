// SPDX-License-Identifier: GPL-3.0-or-later
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createOdjobProvider } from "../../server/src/process/windows.ts";
import { createCommandRunner, type CommandRunner } from "../src/commands.ts";
import type { ToolHostConfig } from "../src/protocol.ts";

const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(process.platform !== "win32")("Windows command runner with real odjob", () => {
  let base: string;
  let odjobPath: string;
  const runners: CommandRunner[] = [];
  const pids = new Set<number>();
  let sequence = 0;

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), "builtin-win-job-"));
    odjobPath = await createOdjobProvider({ dataDir: base })();
  }, 180_000);

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((runner) => runner.close()));
    // If an assertion fails, only clean up children created by this suite.
    for (const pid of pids) {
      try { process.kill(pid); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    pids.clear();
  });

  afterAll(async () => {
    if (base) await rm(base, { recursive: true, force: true });
  });

  async function setup(): Promise<{ runner: CommandRunner; config: ToolHostConfig }> {
    const root = path.join(base, String(++sequence));
    const tmpDir = path.join(root, "private");
    const outputDir = path.join(tmpDir, "output");
    await mkdir(outputDir, { recursive: true });
    const config: ToolHostConfig = {
      root, tmpDir, outputDir, preset: "workspace_write", sandboxed: false, network: false,
      denyRead: [], denyWrite: [], commandTimeoutMs: 15_000, maxOutputBytes: 1024 * 1024, odjobPath,
      // PowerShell uses PATHEXT even for absolute .exe paths; production buildBuiltinEnv preserves it too.
      env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", PATH: process.env.PATH ?? "", PATHEXT: ".COM;.EXE;.BAT;.CMD", HOME: root, USERPROFILE: root },
    };
    const runner = createCommandRunner(config);
    runners.push(runner);
    return { runner, config };
  }

  async function processTree(root: string, background = false): Promise<{ command: string; pidFile: string }> {
    const pidFile = path.join(root, "tree.json");
    const child = path.join(root, "child.cjs");
    const parent = path.join(root, "parent.cjs");
    await writeFile(child, "setInterval(()=>{},1000)");
    await writeFile(parent, `const fs=require('node:fs');const cp=require('node:child_process');const child=cp.spawn(process.execPath,[${JSON.stringify(child)}],{detached:true,stdio:'ignore',windowsHide:true});child.unref();fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify([process.pid,child.pid]));${background ? "process.exit(0)" : "setInterval(()=>{},1000)"}`);
    return { command: `& ${quote(process.execPath)} ${quote(parent)}; exit $LASTEXITCODE`, pidFile };
  }

  async function readPids(file: string): Promise<number[]> {
    const end = Date.now() + 10_000;
    while (true) {
      try {
        const values = JSON.parse(await readFile(file, "utf8")) as number[];
        for (const pid of values) pids.add(pid);
        return values;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
        if (Date.now() >= end) throw new Error("command did not create its process tree");
        await pause(20);
      }
    }
  }

  function expectGone(values: number[]): void {
    for (const pid of values) {
      expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
      pids.delete(pid);
    }
  }

  it("captures PowerShell output and preserves its exit code", async () => {
    const { runner } = await setup();
    const result = await runner.run({ command: "Write-Output 'windows-job'; exit 7" });
    expect(result).toMatchObject({ reason: "completed", exitCode: 7, treeCleaned: true });
    expect(result.output).toContain("windows-job");
    expect(await readFile(result.outputFile, "utf8")).toBe(result.output);
  }, 30_000);

  it("kills the command and its detached descendant on timeout", async () => {
    const { runner, config } = await setup();
    const { command, pidFile } = await processTree(config.root);
    const pending = runner.run({ command, timeoutMs: 3000 });
    void pending.catch(() => {});
    const values = await readPids(pidFile);
    expect(await pending).toMatchObject({ reason: "timeout", treeCleaned: true });
    expectGone(values);
  }, 30_000);

  it("waits for detached descendants to end before cancellation resolves", async () => {
    const { runner, config } = await setup();
    const { command, pidFile } = await processTree(config.root);
    const abort = new AbortController();
    const pending = runner.run({ command }, abort.signal);
    void pending.catch(() => {});
    const values = await readPids(pidFile);
    abort.abort();
    expect(await pending).toMatchObject({ reason: "cancelled", treeCleaned: true });
    expectGone(values);
  }, 30_000);

  it("cleans background descendants after the root exits normally", async () => {
    const { runner, config } = await setup();
    const { command, pidFile } = await processTree(config.root, true);
    const result = await runner.run({ command });
    expect(result, result.output).toMatchObject({ reason: "completed", exitCode: 0, treeCleaned: true });
    const values = await readPids(pidFile);
    expectGone(values);
  }, 30_000);

  it("close cancels active work and leaves no detached child", async () => {
    const { runner, config } = await setup();
    const { command, pidFile } = await processTree(config.root);
    const pending = runner.run({ command });
    void pending.catch(() => {});
    const values = await readPids(pidFile);
    await runner.close();
    expect(await pending).toMatchObject({ reason: "cancelled", treeCleaned: true });
    expectGone(values);
    await expect(runner.run({ command: "Write-Output should-not-start" })).rejects.toMatchObject({ code: "closed" });
  }, 30_000);
});
