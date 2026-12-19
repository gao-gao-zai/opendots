// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm, rename, lstat, symlink, link, readdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { prepareHostEnvironment } from "../agents/host-environment.ts";
import { checkedWindowsWorkspacePath, createWindowsTemporaryBase, prepareWindowsWorkspace, secureWindowsWorkspaceBase, type WindowsTemporaryBase, type WindowsWorkspace } from "./windows-workspace.ts";

describe("Windows workspace path validation", () => {
  it("rejects remote, device, ADS and ambiguous paths before invoking a helper", () => {
    for (const input of ["\\\\server\\share", "\\\\?\\C:\\work", "C:relative", "C:\\work\\..\\secret", "C:\\work\\x:stream", "C:\\work\\NUL", "C:\\work\\trailing.", "C:\\work\\a\\\\b"]) {
      expect(() => checkedWindowsWorkspacePath(input)).toThrow();
    }
    expect(checkedWindowsWorkspacePath("C:/本地 项目/" )).toBe("C:\\本地 项目");
    expect(checkedWindowsWorkspacePath("C:\\")).toBe("C:\\");
  });
  it("rejects temporary paths that leave no room for PSEC and legacy cache suffixes", async () => {
    await expect(createWindowsTemporaryBase({ parent: `C:\\${"a".repeat(100)}` })).rejects.toThrow(/100-character budget/);
  });
});

describe.skipIf(process.platform !== "win32")("Windows private workspace real handle I/O", () => {
  let fixture: string, source: string, privateBase: string, workspace: WindowsWorkspace | undefined, temporaryBase: WindowsTemporaryBase | undefined;
  beforeEach(async () => {
    fixture = await mkdtemp(path.join(tmpdir(), "od-wsb-work-"));
    source = path.join(fixture, "source"); await mkdir(source);
    const platformTmpDir = path.join(fixture, "platform-tmp"), agentTmpDir = path.join(platformTmpDir, "agents", "self");
    await mkdir(agentTmpDir, { recursive: true });
    // Secure only this dedicated current-agent directory; the host's shared TEMP
    // deliberately grants other sandbox users write access and stays unchanged.
    privateBase = await secureWindowsWorkspaceBase({ platformTmpDir, agentTmpDir });
    await writeFile(path.join(source, "hello.txt"), "original\n");
  });
  afterEach(async () => {
    if (workspace) await workspace.cleanup({ discardFailed: true }).catch(() => {});
    workspace = undefined;
    if (temporaryBase) await temporaryBase.cleanupEmpty().catch(() => {});
    temporaryBase = undefined;
    await rm(fixture, { recursive: true, force: true });
  });
  const prepare = (preset: "read_only" | "ask" | "workspace_write" = "workspace_write", extra: Partial<Parameters<typeof prepareWindowsWorkspace>[0]> = {}) => prepareWindowsWorkspace({ sourceRoot: source, privateBase, preset, denyRead: [], denyWrite: [], ...extra });

  async function prepareComputerTask(preset: "read_only" | "ask" | "workspace_write") {
    const agentId = "ag_mxc_host_test";
    const dirs = await prepareHostEnvironment(fixture, agentId, 2);
    await writeFile(path.join(dirs.cwd, "work.txt"), "work before");
    await writeFile(path.join(dirs.outputDir, "saved.txt"), "saved before");
    workspace = await prepare(preset, { sourceRoot: dirs.root, hostEnvironment: { agentId, generation: 2 } });
    return { dirs, staged: workspace, stagedOutput: path.join(workspace.tmpDir, "output") };
  }

  it("publishes non-Git work and output together but never stages or publishes tmp or the owner marker", async () => {
    const { dirs, staged, stagedOutput } = await prepareComputerTask("workspace_write");
    const marker = await readFile(dirs.ownerFile);
    await expect(access(path.join(staged.root, ".git"))).rejects.toThrow();
    await expect(access(path.join(staged.root, "owner.json"))).rejects.toThrow();
    expect(await readFile(path.join(stagedOutput, "saved.txt"), "utf8")).toBe("saved before");
    const output = "00000000-0000-4000-8000-000000000000.log";
    await writeFile(path.join(staged.root, "work.txt"), "work after");
    await writeFile(path.join(stagedOutput, output), "result");
    await writeFile(path.join(staged.tmpDir, "private.txt"), "scratch");
    expect((await staged.reconcile(undefined, output)).written.sort()).toEqual([`output/${output}`, "work/work.txt"]);
    expect(await readFile(path.join(dirs.cwd, "work.txt"), "utf8")).toBe("work after");
    expect(await readFile(path.join(dirs.outputDir, output), "utf8")).toBe("result");
    expect(await readdir(dirs.tmpDir)).toEqual([]);
    expect(await readFile(dirs.ownerFile)).toEqual(marker);
  }, 120_000);

  it("leaves both managed destinations intact on output conflict or missing command result", async () => {
    const { dirs, staged, stagedOutput } = await prepareComputerTask("ask");
    await writeFile(path.join(staged.root, "work.txt"), "work after");
    await writeFile(path.join(stagedOutput, "saved.txt"), "sandbox result");
    await writeFile(path.join(dirs.outputDir, "saved.txt"), "user result");
    await expect(staged.reconcile()).rejects.toThrow(/concurrently/);
    expect(await readFile(path.join(dirs.cwd, "work.txt"), "utf8")).toBe("work before");
    expect(await readFile(path.join(dirs.outputDir, "saved.txt"), "utf8")).toBe("user result");
    expect(await readFile(path.join(stagedOutput, "saved.txt"), "utf8")).toBe("sandbox result");
    await staged.cleanup({ discardFailed: true });
    const missing = await prepareComputerTask("ask");
    await writeFile(path.join(missing.staged.root, "work.txt"), "work after");
    await expect(missing.staged.reconcile(undefined, "00000000-0000-4000-8000-000000000000.log")).rejects.toThrow(/nothing was published/);
    expect(await readFile(path.join(missing.dirs.cwd, "work.txt"), "utf8")).toBe("work before");
  }, 120_000);

  it("rejects swapped private output anchors and changed host ownership", async () => {
    const { dirs, staged, stagedOutput } = await prepareComputerTask("workspace_write");
    await rename(stagedOutput, `${stagedOutput}-old`);
    await mkdir(stagedOutput);
    await writeFile(path.join(stagedOutput, "replacement.txt"), "discard");
    await expect(staged.reconcile()).rejects.toThrow(/directory identity changed/);
    expect(await readdir(dirs.outputDir)).toEqual(["saved.txt"]);
    await staged.cleanup({ discardFailed: true });
    const changed = await prepareComputerTask("read_only");
    await writeFile(changed.dirs.ownerFile, JSON.stringify({ version: 1, agentId: "different-agent", environmentGeneration: 2 }));
    await expect(changed.staged.reconcile()).rejects.toThrow(/owner or generation changed/);
    expect(await readFile(path.join(changed.dirs.cwd, "work.txt"), "utf8")).toBe("work before");
  }, 120_000);

  it("creates a short private base without changing the shared temporary parent ACL", async () => {
    const execute = promisify(execFile), icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
    const parentAcl = (await execute(icacls, [tmpdir()], { encoding: "utf8", windowsHide: true })).stdout;
    temporaryBase = await createWindowsTemporaryBase();
    expect(path.dirname(temporaryBase.path).toLowerCase()).toBe(tmpdir().replace(/\\$/, "").toLowerCase());
    expect(path.basename(temporaryBase.path)).toMatch(/^w-[0-9a-f]{32}$/);
    expect(temporaryBase.identity).toMatch(/^[0-9a-f]{8}:[0-9a-f]{16}$/);
    expect(path.join(temporaryBase.path, "s", "tmp").length).toBeLessThanOrEqual(100);
    expect((await execute(icacls, [tmpdir()], { encoding: "utf8", windowsHide: true })).stdout).toBe(parentAcl);
    workspace = await prepare("workspace_write", { privateBase: temporaryBase.path, privateBaseIdentity: temporaryBase.identity, cleanupPrivateBase: true });
    expect(path.basename(workspace.sandboxRoot)).toBe("s"); expect(path.basename(workspace.controlDir)).toBe("c");
    await writeFile(path.join(workspace.root, "hello.txt"), "short workspace edit");
    expect((await workspace.reconcile()).written).toEqual(["hello.txt"]);
    expect(await readFile(path.join(source, "hello.txt"), "utf8")).toBe("short workspace edit");
    await expect(temporaryBase.cleanupEmpty()).rejects.toThrow(/not empty/);
    await workspace.cleanup();
    await expect(access(temporaryBase.path)).rejects.toThrow();
    await temporaryBase.cleanupEmpty();
  }, 120_000);

  it("binds short-base preparation and empty cleanup to the recorded identity", async () => {
    temporaryBase = await createWindowsTemporaryBase();
    await expect(prepare("workspace_write", { privateBase: temporaryBase.path, cleanupPrivateBase: true })).rejects.toThrow(/identity-bound/);
    await expect(prepare("workspace_write", { privateBase: temporaryBase.path, privateBaseIdentity: "00000000:0000000000000000", cleanupPrivateBase: true })).rejects.toThrow(/identity changed/);
    await expect(access(temporaryBase.path)).resolves.toBeUndefined();
    await writeFile(path.join(temporaryBase.path, "keep.txt"), "preserve");
    await expect(temporaryBase.cleanupEmpty()).rejects.toThrow(/not empty/);
    expect(await readFile(path.join(temporaryBase.path, "keep.txt"), "utf8")).toBe("preserve");
    await rm(path.join(temporaryBase.path, "keep.txt"));
    await temporaryBase.cleanupEmpty();
  }, 120_000);

  it("cleans an empty temporary base after preparation failure", async () => {
    temporaryBase = await createWindowsTemporaryBase();
    await expect(prepare("workspace_write", { privateBase: temporaryBase.path, privateBaseIdentity: temporaryBase.identity, cleanupPrivateBase: true, limits: { maxFileBytes: 2 } })).rejects.toThrow(/byte budget/);
    await expect(access(temporaryBase.path)).rejects.toThrow();
    await temporaryBase.cleanupEmpty();
  }, 120_000);

  it("refuses replacement bases during workspace and empty-base cleanup", async () => {
    temporaryBase = await createWindowsTemporaryBase();
    workspace = await prepare("workspace_write", { privateBase: temporaryBase.path, privateBaseIdentity: temporaryBase.identity, cleanupPrivateBase: true });
    const replacement = await createWindowsTemporaryBase(), moved = `${temporaryBase.path}-held`;
    await rename(temporaryBase.path, moved);
    try {
      await rename(replacement.path, temporaryBase.path);
      try {
        await expect(workspace.cleanup()).rejects.toThrow(/identity changed/);
        await expect(temporaryBase.cleanupEmpty()).rejects.toThrow(/identity changed/);
        expect(await readdir(temporaryBase.path)).toEqual([]);
      } finally { await rename(temporaryBase.path, replacement.path); }
    } finally {
      await rename(moved, temporaryBase.path);
      await replacement.cleanupEmpty();
    }
    await workspace.cleanup();
  }, 120_000);

  it("secures only current-agent temporary paths and refuses junction aliases", async () => {
    const agentTmpDir = path.dirname(privateBase), platformTmpDir = path.dirname(path.dirname(agentTmpDir));
    expect(await secureWindowsWorkspaceBase({ agentTmpDir, platformTmpDir })).toBe(privateBase);
    await expect(secureWindowsWorkspaceBase({ agentTmpDir: source, platformTmpDir })).rejects.toThrow(/only a current-agent/);
    const alias = path.join(platformTmpDir, "agents", "alias"); await symlink(source, alias, "junction");
    await expect(secureWindowsWorkspaceBase({ agentTmpDir: alias, platformTmpDir })).rejects.toThrow(/reparse|safely/);
    expect(await readFile(path.join(source, "hello.txt"), "utf8")).toBe("original\n");
  }, 120_000);

  it("copies ordinary binary/text files without original git/config or credentials", async () => {
    await mkdir(path.join(source, ".git")); await writeFile(path.join(source, ".git", "config"), "do-not-copy");
    await writeFile(path.join(source, ".env"), "FAKE_SECRET=not-a-real-key");
    await writeFile(path.join(source, "binary.bin"), Buffer.from([0, 1, 255, 2]));
    workspace = await prepare();
    expect(await readFile(path.join(workspace.root, "binary.bin"))).toEqual(Buffer.from([0, 1, 255, 2]));
    expect(await readFile(path.join(workspace.root, "hello.txt"), "utf8")).toBe("original\n");
    await expect(access(path.join(workspace.root, ".git"))).rejects.toThrow();
    await expect(access(path.join(workspace.root, ".env"))).rejects.toThrow();
    expect(path.dirname(workspace.controlDir)).toBe(privateBase);
    expect(path.dirname(workspace.sandboxRoot)).toBe(privateBase);
    expect(workspace.policyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(await workspace.reconcile()).toMatchObject({ written: [], unchanged: 2, journal: null });
  }, 120_000);

  it("initializes isolated Git metadata without reading source Git configuration", async () => {
    const execute = promisify(execFile);
    const where = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "where.exe");
    const executable = (await execute(where, ["git.exe"], { encoding: "utf8", windowsHide: true })).stdout.trim().split(/\r?\n/)[0]!;
    await mkdir(path.join(source, ".git"));
    await writeFile(path.join(source, ".git", "config"), "[core]\n\thooksPath = UNTRUSTED_SOURCE_HOOKS\n");
    workspace = await prepare("workspace_write", { initializeGit: { executable } });
    expect(await readFile(path.join(workspace.root, ".git", "config"), "utf8")).not.toContain("UNTRUSTED_SOURCE_HOOKS");
    expect((await execute(executable, ["--no-pager", "log", "-1", "--format=%s"], { cwd: workspace.root, encoding: "utf8", windowsHide: true })).stdout.trim()).toBe("OpenDots private workspace baseline");
    expect((await workspace.reconcile()).written).toEqual([]);
    expect(await readFile(path.join(source, ".git", "config"), "utf8")).toContain("UNTRUSTED_SOURCE_HOOKS");
    await workspace.cleanup();
    await expect(access(workspace.sandboxRoot)).rejects.toThrow();
  }, 120_000);

  it("writes through pinned source handles, supports new subdirectories and advances baseline", async () => {
    workspace = await prepare();
    await writeFile(path.join(workspace.root, "hello.txt"), "edited\n");
    await mkdir(path.join(workspace.root, "新目录"));
    await writeFile(path.join(workspace.root, "新目录", "created.txt"), "new\n");
    const result = await workspace.reconcile();
    expect(result.written.sort()).toEqual(["hello.txt", "新目录", "新目录/created.txt"].sort());
    expect(await readFile(path.join(source, "hello.txt"), "utf8")).toBe("edited\n");
    expect(await readFile(path.join(source, "新目录", "created.txt"), "utf8")).toBe("new\n");
    expect(result.journal).toBeTruthy();
    expect(await readFile(path.join(result.journal!, "committed"))).toEqual(Buffer.from([1]));
    const records = JSON.parse(await readFile(path.join(result.journal!, "pending.json"), "utf8")) as { path: string }[];
    expect(await readFile(path.join(result.journal!, `${records.findIndex(x => x.path === "hello.txt")}.before`), "utf8")).toBe("original\n");
    await writeFile(path.join(workspace.root, "新目录", "created.txt"), "newer\n");
    expect((await workspace.reconcile()).written).toEqual(["新目录/created.txt"]);
    expect(await readFile(path.join(source, "新目录", "created.txt"), "utf8")).toBe("newer\n");
  }, 120_000);

  it("detects concurrent source edits before any changed file is written", async () => {
    await writeFile(path.join(source, "second.txt"), "second original");
    workspace = await prepare();
    await writeFile(path.join(workspace.root, "hello.txt"), "agent change");
    await writeFile(path.join(workspace.root, "second.txt"), "another agent change");
    await writeFile(path.join(source, "second.txt"), "user change");
    await expect(workspace.reconcile()).rejects.toThrow(/concurrently/);
    expect(await readFile(path.join(source, "hello.txt"), "utf8")).toBe("original\n");
    expect(await readFile(path.join(source, "second.txt"), "utf8")).toBe("user change");
    await expect(workspace.cleanup()).rejects.toThrow(/retained/);
    expect(await readFile(path.join(workspace.root, "hello.txt"), "utf8")).toBe("agent change");
    await expect(workspace.reconcile()).rejects.toThrow(/retained/);
  }, 120_000);

  it("exports empty directories and rejects concurrently created directory targets", async () => {
    workspace = await prepare();
    await mkdir(path.join(workspace.root, "empty", "nested"), { recursive: true });
    expect((await workspace.reconcile()).written.sort()).toEqual(["empty", "empty/nested"]);
    expect((await lstat(path.join(source, "empty", "nested"))).isDirectory()).toBe(true);
    await mkdir(path.join(workspace.root, "collision")); await mkdir(path.join(source, "collision"));
    await expect(workspace.reconcile()).rejects.toThrow(/directory changed concurrently/);
  }, 120_000);

  it("refuses deletion, protected writes and read-only mutations without changing the original", async () => {
    workspace = await prepare("read_only");
    await writeFile(path.join(workspace.root, "hello.txt"), "changed outside sandbox fixture");
    await expect(workspace.reconcile()).rejects.toThrow(/Read-only/);
    expect(await readFile(path.join(source, "hello.txt"), "utf8")).toBe("original\n");
    await workspace.cleanup({ discardFailed: true }); workspace = await prepare();
    await rm(path.join(workspace.root, "hello.txt"));
    await expect(workspace.reconcile()).rejects.toThrow(/deletion/);
    expect(await readFile(path.join(source, "hello.txt"), "utf8")).toBe("original\n");
    await workspace.cleanup({ discardFailed: true }); workspace = await prepare("workspace_write", { denyWrite: [path.join(source, "hello.txt")] });
    await writeFile(path.join(workspace.root, "hello.txt"), "forbidden change");
    await expect(workspace.reconcile()).rejects.toThrow(/protected/);
    expect(await readFile(path.join(source, "hello.txt"), "utf8")).toBe("original\n");
  }, 120_000);

  it("excludes deny-read subtrees and rejects creating a protected target", async () => {
    const hidden = path.join(source, "hidden"); await mkdir(hidden); await writeFile(path.join(hidden, "secret.txt"), "dummy secret");
    workspace = await prepare("workspace_write", { denyRead: [hidden] });
    await expect(access(path.join(workspace.root, "hidden"))).rejects.toThrow();
    await mkdir(path.join(workspace.root, "hidden")); await writeFile(path.join(workspace.root, "hidden", "secret.txt"), "attempt");
    await expect(workspace.reconcile()).rejects.toThrow(/protected/);
    expect(await readFile(path.join(hidden, "secret.txt"), "utf8")).toBe("dummy secret");
  }, 120_000);

  it("rejects source junctions and hard-linked files instead of following them", async () => {
    const outside = path.join(fixture, "outside"); await mkdir(outside); await writeFile(path.join(outside, "dummy.txt"), "outside");
    await symlink(outside, path.join(source, "junction"), "junction");
    await expect(prepare()).rejects.toThrow(/reparse|safely/);
    await rm(path.join(source, "junction"));
    await link(path.join(outside, "dummy.txt"), path.join(source, "hardlinked.txt"));
    await expect(prepare()).rejects.toThrow(/hard-linked|safely/);
    expect(await readFile(path.join(outside, "dummy.txt"), "utf8")).toBe("outside");
  }, 120_000);

  it("rejects malicious staged hard links and changed source directory identities", async () => {
    await mkdir(path.join(source, "dir")); await writeFile(path.join(source, "dir", "file.txt"), "old");
    workspace = await prepare();
    await writeFile(path.join(workspace.root, "dir", "file.txt"), "change");
    await rename(path.join(source, "dir"), path.join(source, "old-dir")); await mkdir(path.join(source, "dir")); await writeFile(path.join(source, "dir", "file.txt"), "old");
    await expect(workspace.reconcile()).rejects.toThrow(/directory changed concurrently/);
    expect(await readFile(path.join(source, "dir", "file.txt"), "utf8")).toBe("old");
    await workspace.cleanup({ discardFailed: true }); workspace = await prepare();
    await link(path.join(source, "hello.txt"), path.join(workspace.root, "alias.txt"));
    await expect(workspace.reconcile()).rejects.toThrow(/hard-linked/);
  }, 120_000);

  it("enforces budgets, pre-aborted cancellation and identity-bound cleanup", async () => {
    await expect(prepare("workspace_write", { limits: { maxFileBytes: 2 } })).rejects.toThrow(/byte budget/);
    await expect(prepare("workspace_write", { signal: AbortSignal.abort() })).rejects.toThrow();
    workspace = await prepare();
    const sandboxRoot = workspace.sandboxRoot, controlDir = workspace.controlDir;
    expect((await lstat(sandboxRoot)).isDirectory()).toBe(true);
    await workspace.cleanup();
    await expect(access(sandboxRoot)).rejects.toThrow(); await expect(access(controlDir)).rejects.toThrow();
    expect(await readdir(source)).toContain("hello.txt");
    await expect(workspace.reconcile()).rejects.toThrow(/closed/);
  }, 120_000);

  it("bounds cumulative durable recovery journals before additional source writes", async () => {
    workspace = await prepare("workspace_write", { limits: { maxTotalBytes: 400 } });
    await writeFile(path.join(workspace.root, "hello.txt"), "first edit");
    await workspace.reconcile();
    await writeFile(path.join(workspace.root, "hello.txt"), "second edit");
    await expect(workspace.reconcile()).rejects.toThrow(/journals exceeded cumulative budget/);
    expect(await readFile(path.join(source, "hello.txt"), "utf8")).toBe("first edit");
    expect(await readFile(path.join(workspace.root, "hello.txt"), "utf8")).toBe("second edit");
  }, 120_000);
});
