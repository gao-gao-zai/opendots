// SPDX-License-Identifier: GPL-3.0-or-later
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ODJOB_SOURCE } from "./odjob-source.ts";
import { createOdjobProvider, createWindowsBackend, compileCommand, cscCandidates } from "./windows.ts";
import { waitExit } from "./backend.ts";

describe.skipIf(process.platform !== "win32")("Windows helper cleanup contract (real processes, no model)", () => {
  let base: string, helper: string;
  let sequence = 0;
  const env = { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", WINDIR: process.env.SystemRoot ?? "C:\\Windows" };
  beforeAll(async () => { base = await mkdtemp(path.join(tmpdir(), "odjob-cleanup-")); helper = await createOdjobProvider({ dataDir: base })(); }, 60_000);
  afterAll(async () => { if (base) await rm(base, { recursive: true, force: true }); });

  async function altered(from: string, to: string): Promise<string> {
    expect(ODJOB_SOURCE).toContain(from);
    const dir = path.join(base, `altered-${++sequence}`); await mkdir(dir);
    await writeFile(path.join(dir, "helper.cs"), ODJOB_SOURCE.replace(from, to));
    const cmd = compileCommand(cscCandidates(env)[0]!, dir, "helper.cs", "helper.exe");
    await new Promise<void>((resolve, reject) => execFile(cmd.file, cmd.args, { cwd: cmd.cwd, env, windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => error ? reject(new Error(stdout + stderr)) : resolve()));
    return path.join(dir, "helper.exe");
  }

  async function execute(exe = helper, argv: [string, ...string[]] = [process.execPath, "-e", "process.stdout.write('managed-ok')"]) {
    const backend = createWindowsBackend({ dataDir: base, odjobPath: exe, hostEnv: env, nativeExit: true });
    const proc = await backend.launch({ argv, env, cwd: base, target: { kind: "managed", processId: `fixture-${++sequence}` } });
    let stdout = "", stderr = "";
    proc.stdout.on("data", data => { stdout += data; }); proc.stderr.on("data", data => { stderr += data; }); proc.stdin.end();
    const ready = proc.ready; void ready.catch(() => {});
    const ending = await waitExit(proc.child);
    const handle = await ready;
    let cleanupError: unknown;
    try { await handle.ensureGone(true); } catch (error) { cleanupError = error; }
    return { ...ending, stdout, stderr, cleanupError };
  }

  it("native exit preserves command output and nonzero exit status after confirmed cleanup", async () => {
    const result = await execute(helper, [process.execPath, "-e", "process.stdout.write('managed-ok');process.exitCode=7"]);
    expect(result.code).toBe(7); expect(result.stdout).toBe("managed-ok"); expect(result.cleanupError).toBeUndefined();
  }, 30_000);

  it("a cleanup failure cannot become the command's successful exit status", async () => {
    const exe = await altered("List<IntPtr> escaped = new List<IntPtr>();", 'why = "5 injected cleanup failure"; return false;\n    List<IntPtr> escaped = new List<IntPtr>();');
    const result = await execute(exe, [process.execPath, "-e", "process.stderr.write('no-newline')"]);
    expect(result.code).toBe(203); expect(result.stderr).toContain("injected cleanup failure");
    expect(result.cleanupError).toBeInstanceOf(Error);
    expect((result.cleanupError as Error).message).toContain("后代进程清理失败");
  }, 30_000);

  it("failed ResumeThread ends the suspended child without running its code", async () => {
    const marker = path.join(base, "must-not-run.txt");
    const exe = await altered("if (ResumeThread(pi.hThread) == WAIT_FAILED)", "if (true)");
    const result = await execute(exe, [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad')`]);
    expect(result.code).toBe(200); expect(result.stderr).toContain("ResumeThread failed");
    expect(result.cleanupError).toBeInstanceOf(Error);
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);
});
