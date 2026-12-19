// SPDX-License-Identifier: GPL-3.0-or-later
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWindowsBackend } from "./windows.ts";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawnChild: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), execFile: mocks.execFile }));
vi.mock("./pgroup.ts", async importOriginal => ({ ...await importOriginal<typeof import("./pgroup.ts")>(), spawnChild: mocks.spawnChild }));

function exitedChild(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: 0, signalCode: null, kill: vi.fn(),
  });
  child.stderr.end("ODJOB1 ok 4242 2026-11-15T10:00:00.1234567Z\n");
  return child as unknown as ChildProcess;
}

describe("Windows Job cleanup confirmation", () => {
  afterEach(() => { mocks.execFile.mockReset(); mocks.spawnChild.mockReset(); });

  async function launch(nativeExit = false) {
    mocks.spawnChild.mockResolvedValue(exitedChild());
    const backend = createWindowsBackend({ dataDir: "C:\\fixture", odjobPath: "C:\\fixture\\odjob.exe", hostEnv: {}, nativeExit });
    return backend.launch({ argv: ["C:\\fixture\\command.exe"], cwd: "C:\\fixture", env: {}, target: { kind: "managed", processId: "fixture" } });
  }

  it("does not infer cleanup from a normally exited helper when the Job query fails", async () => {
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback({ code: 203 }, "", "unconfirmed descendants"));
    const handle = await (await launch()).ready;
    await expect(handle.ensureGone(true)).rejects.toThrow(/203.*unconfirmed descendants/);
    expect(mocks.execFile).toHaveBeenCalledOnce();
  });

  it.each([false, true])("native exit is an explicit builtin-only option: %s", async nativeExit => {
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(null, "gone", ""));
    const handle = await (await launch(nativeExit)).ready;
    await handle.ensureGone(true);
    const launchedArgs = mocks.spawnChild.mock.calls[0]![1] as string[];
    const killedArgs = mocks.execFile.mock.calls[0]![1] as string[];
    expect(launchedArgs.includes("--native-exit")).toBe(nativeExit);
    expect(killedArgs.includes("--native-exit")).toBe(nativeExit);
    expect(killedArgs).toContain("4242");
    expect(killedArgs).toContain("2026-11-15T10:00:00.1234567Z");
  });

  it("a post-handshake cleanup failure stays fatal after the named Job is already gone", async () => {
    const child = exitedChild();
    child.stderr = new PassThrough();
    (child.stderr as PassThrough).end("ODJOB1 ok 4242 2026-11-15T10:00:00.1234567Z\nODJOB1 cleanup_failed 5 escaped process\n");
    mocks.spawnChild.mockResolvedValue(child);
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(null, "gone", ""));
    const backend = createWindowsBackend({ dataDir: "C:\\fixture", odjobPath: "C:\\fixture\\odjob.exe", hostEnv: {} });
    const launched = await backend.launch({ argv: ["C:\\fixture\\command.exe"], cwd: "C:\\fixture", env: {}, target: { kind: "managed", processId: "fixture" } });
    const handle = await launched.ready;
    await expect(handle.ensureGone(true)).rejects.toThrow(/后代进程清理失败/);
    await expect(handle.ensureGone(true)).rejects.toThrow(/后代进程清理失败/);
  });

  it("does not accept a truncated cleanup stream even when the Job is gone", async () => {
    const child = exitedChild(); child.stderr = new PassThrough();
    (child.stderr as PassThrough).write("ODJOB1 ok 4242 2026-11-15T10:00:00.1234567Z\n");
    mocks.spawnChild.mockResolvedValue(child);
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(null, "gone", ""));
    const backend = createWindowsBackend({ dataDir: "C:\\fixture", odjobPath: "C:\\fixture\\odjob.exe", hostEnv: {} });
    const launched = await backend.launch({ argv: ["C:\\fixture\\command.exe"], cwd: "C:\\fixture", env: {}, target: { kind: "managed", processId: "fixture" } });
    const handle = await launched.ready;
    child.stderr!.destroy(new Error("fixture truncated stderr"));
    await expect(handle.ensureGone(true)).rejects.toThrow(/未完整接收/);
  });
});
