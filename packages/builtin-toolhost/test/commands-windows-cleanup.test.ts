// SPDX-License-Identifier: GPL-3.0-or-later
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCommandRunner, type CommandRunner } from "../src/commands.ts";
import { ToolError, type ToolHostConfig } from "../src/protocol.ts";

const backendLaunch = vi.hoisted(() => vi.fn());
vi.mock("../../server/src/process/windows.ts", () => ({ createWindowsBackend: () => ({ launch: backendLaunch }) }));

class FakeBroker extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => {
    if (this.exitCode === null) { this.exitCode = 1; this.emit("exit", 1, null); }
    this.stdout.end(); this.stderr.end();
    return true;
  });
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

describe.skipIf(process.platform !== "win32")("Windows command backend cleanup failures", () => {
  const directories: string[] = [], runners: CommandRunner[] = [];
  afterEach(async () => {
    await Promise.all(runners.splice(0).map(runner => runner.close().catch(() => {})));
    await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    backendLaunch.mockReset();
  });

  async function setup(): Promise<CommandRunner> {
    const base = await mkdtemp(path.join(tmpdir(), "builtin-cleanup-error-")); directories.push(base);
    const root = path.join(base, "work"), tmpDir = path.join(base, "private"), outputDir = path.join(tmpDir, "output");
    await mkdir(root); await mkdir(outputDir, { recursive: true });
    const config: ToolHostConfig = {
      root, tmpDir, outputDir, sandboxed: true, privateWindowsPaths: true, network: false, preset: "workspace_write",
      env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }, denyRead: [], denyWrite: [],
      commandTimeoutMs: 5000, maxOutputBytes: 1024, odjobPath: path.join(base, "not-executed-odjob.exe"),
    };
    const runner = createCommandRunner(config); runners.push(runner); return runner;
  }

  async function expectFatal(runner: CommandRunner, failure: ToolError): Promise<void> {
    await expect(runner.close()).rejects.toBe(failure);
    await expect(runner.close()).rejects.toBe(failure);
    // The saved cleanup failure takes precedence even after close() marked the
    // runner closed. A new command must never invoke the backend again.
    await expect(runner.run({ command: "Write-Output must-not-start" })).rejects.toBe(failure);
    expect(backendLaunch).toHaveBeenCalledTimes(1);
  }

  it("preserves a cleanup_failed thrown directly by launch and keeps the runner fatal", async () => {
    const runner = await setup(), failure = new ToolError("cleanup_failed", "launch left unconfirmed descendants");
    backendLaunch.mockRejectedValueOnce(failure);
    await expect(runner.run({ command: "Write-Output fixture" })).rejects.toBe(failure);
    await expectFatal(runner, failure);
  });

  it("preserves a cleanup_failed readiness rejection even after the broker has exited", async () => {
    const runner = await setup(), failure = new ToolError("cleanup_failed", "handshake recovery could not confirm the Job");
    const child = new FakeBroker(), ready = deferred<{ ensureGone(): Promise<void> }>();
    child.exitCode = 0;
    backendLaunch.mockImplementationOnce(async () => {
      ready.reject(failure);
      return { child: child as unknown as ChildProcess, stdout: child.stdout, stderr: child.stderr, ready: ready.promise };
    });
    await expect(runner.run({ command: "Write-Output fixture" })).rejects.toBe(failure);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.stdout.destroyed).toBe(true); expect(child.stderr.destroyed).toBe(true);
    await expectFatal(runner, failure);
  });

  it("does not let cancellation hide a later cleanup_failed readiness rejection", async () => {
    const runner = await setup(), failure = new ToolError("cleanup_failed", "cancelled launch retained its Job");
    const child = new FakeBroker(), ready = deferred<{ ensureGone(): Promise<void> }>();
    backendLaunch.mockResolvedValueOnce({ child: child as unknown as ChildProcess, stdout: child.stdout, stderr: child.stderr, ready: ready.promise });
    const pending = runner.run({ command: "Write-Output fixture" });
    const pendingAssertion = expect(pending).rejects.toBe(failure);
    await vi.waitFor(() => expect(backendLaunch).toHaveBeenCalledOnce());
    const closing = runner.close();
    const closingAssertion = expect(closing).rejects.toBe(failure);
    ready.reject(failure);
    await Promise.all([pendingAssertion, closingAssertion]);
    await expectFatal(runner, failure);
  });

  it("preserves a post-handshake ensureGone failure and does not release the runner", async () => {
    const runner = await setup(), failure = new ToolError("cleanup_failed", "Job query failed after command exit");
    const child = new FakeBroker(); child.exitCode = 0;
    const ensureGone = vi.fn(async () => { throw failure; });
    backendLaunch.mockResolvedValueOnce({ child: child as unknown as ChildProcess, stdout: child.stdout, stderr: child.stderr, ready: Promise.resolve({ ensureGone }) });
    await expect(runner.run({ command: "Write-Output fixture" })).rejects.toBe(failure);
    expect(ensureGone).toHaveBeenCalledExactlyOnceWith(false);
    await expectFatal(runner, failure);
  });

  it("keeps an ordinary launch rejection recoverable", async () => {
    const runner = await setup();
    backendLaunch.mockRejectedValue(new Error("executable was not found; no process started"));
    await expect(runner.run({ command: "Write-Output first" })).rejects.toMatchObject({ code: "spawn_failed" });
    await expect(runner.run({ command: "Write-Output second" })).rejects.toMatchObject({ code: "spawn_failed" });
    expect(backendLaunch).toHaveBeenCalledTimes(2);
    await expect(runner.close()).resolves.toBeUndefined();
  });
});
