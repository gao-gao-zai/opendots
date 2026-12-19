// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseToolHostConfig } from "../src/config.ts";
import { checkPath, createPolicy, readBounded, resolveConfigPath } from "../src/files-policy.ts";
import { createFileTools } from "../src/files.ts";
import { createCommandRunner } from "../src/commands.ts";
import { privateWindowsAbsolutePath, privateWindowsContains, requestedPrivateWindowsPath } from "../src/private-windows-paths.ts";
import type { ToolHostConfig } from "../src/protocol.ts";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, lstat: vi.fn(actual.lstat), realpath: vi.fn(() => { throw new Error("private path resolution must not query protected ancestors"); }) };
});

describe("private Windows lexical paths", () => {
  it("rejects namespaces, ADS, devices, short names and ambiguous components", () => {
    for (const input of ["\\\\server\\share", "\\\\?\\C:\\x", "C:relative", "C:\\x:stream", "C:\\NUL.txt", "C:\\FOO~1\\x", "C:\\x.\\file", "C:\\x \\file", "C:\\x\\..\\file", "C:\\x\\\\file"]) {
      expect(() => privateWindowsAbsolutePath(input)).toThrow();
    }
    expect(privateWindowsAbsolutePath("C:/本地 项目/src/")).toBe("C:\\本地 项目\\src");
    expect(requestedPrivateWindowsPath("C:\\private\\workspace", "../tmp/hello.txt")).toBe("C:\\private\\tmp\\hello.txt");
    for (const input of ["C:relative", "\\rooted", "//server/share", "x:stream", "sub\\COM1.txt", "FOO~1.txt"]) expect(() => requestedPrivateWindowsPath("C:\\private\\workspace", input)).toThrow();
  });
});

describe.skipIf(process.platform !== "win32")("Windows sandbox broker-bound private directory resolution", () => {
  let fixture: string, root: string, tmp: string, control: string, config: ToolHostConfig;
  beforeEach(async () => {
    vi.mocked(fs.realpath).mockImplementation(() => { throw new Error("private path resolution must not query protected ancestors"); });
    fixture = await fs.mkdtemp(path.join(tmpdir(), "od-private-win-paths-"));
    root = path.join(fixture, "sandbox", "workspace"); tmp = path.join(fixture, "sandbox", "tmp"); control = path.join(fixture, "control");
    for (const directory of [root, tmp, control]) await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(root, "hello.txt"), "hello\n");
    await fs.writeFile(path.join(control, "secret.txt"), "private fixture");
    config = { root, tmpDir: tmp, outputDir: path.join(tmp, "output"), preset: "workspace_write", sandboxed: true, network: false, denyRead: [control], denyWrite: [control], env: {}, commandTimeoutMs: 1000, maxOutputBytes: 4096, privateWindowsPaths: true };
    vi.clearAllMocks();
  });
  afterEach(async () => { await fs.rm(fixture, { recursive: true, force: true }); vi.clearAllMocks(); });

  it("initializes output paths and resolves nearest parents without realpath or ancestor inspection", async () => {
    const parsed = await parseToolHostConfig({ protocolVersion: 1, config });
    expect(parsed.privateWindowsPaths).toBe(true);
    expect((await fs.lstat(parsed.outputDir)).isDirectory()).toBe(true);
    const policy = await createPolicy(parsed);
    expect(await checkPath("hello.txt", policy)).toBe(path.join(root, "hello.txt"));
    expect((await readBounded("hello.txt", policy, 1024)).bytes.toString()).toBe("hello\n");
    expect(await resolveConfigPath(parsed, path.join(root, "missing", "new.txt"))).toBe(path.join(root, "missing", "new.txt"));
    expect(await resolveConfigPath(parsed, path.join(tmp, "new.log"))).toBe(path.join(tmp, "new.log"));
    expect(fs.realpath).not.toHaveBeenCalled();
    for (const [seen] of vi.mocked(fs.lstat).mock.calls) {
      expect([root, tmp].some(anchor => privateWindowsContains(anchor, String(seen)))).toBe(true);
    }
  });

  it("refuses outside/control paths lexically before any filesystem lookup", async () => {
    const policy = await createPolicy(config); vi.mocked(fs.lstat).mockClear();
    for (const target of [path.join(control, "secret.txt"), "../../control/secret.txt", path.join(fixture, "sandbox", "runtime", "node.exe")]) {
      await expect(checkPath(target, policy)).rejects.toMatchObject({ code: "permission_denied" });
    }
    expect(fs.lstat).not.toHaveBeenCalled(); expect(fs.realpath).not.toHaveBeenCalled();
  });

  it("rejects ambiguous raw command cwd before normalization or process creation", async () => {
    const runner = createCommandRunner(config);
    for (const cwd of [`${root.slice(0, 2)}relative`, "\\rooted", "sub\\..\\NUL.txt", "FOO~1\\.."] ) {
      await expect(runner.run({ command: "throw 'must not run'", cwd })).rejects.toMatchObject({ code: "invalid_path" });
    }
    await runner.close();
    expect(fs.realpath).not.toHaveBeenCalled();
  });

  it("reads, writes, edits, lists and searches under private anchors without realpath", async () => {
    const parsed = await parseToolHostConfig({ protocolVersion: 1, config });
    const tools = createFileTools(parsed);
    await tools.call("write", { path: path.join(root.toUpperCase(), "new.txt"), content: "one\ntwo\n" });
    await tools.call("edit", { path: "new.txt", oldText: "two", newText: "three" });
    expect(await tools.call("read", { path: "new.txt" })).toMatchObject({ text: "one\nthree\n" });
    expect(await tools.call("list", { path: "." })).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ path: path.join(root, "new.txt") })]) });
    expect(await tools.call("grep", { path: ".", pattern: "three" })).toMatchObject({ matches: expect.arrayContaining([expect.objectContaining({ path: path.join(root, "new.txt") })]) });
    expect(fs.realpath).not.toHaveBeenCalled();
  });

  it("rejects junctions, dangling links and hardlinked files below the anchor", async () => {
    const policy = await createPolicy(config);
    await fs.symlink(control, path.join(root, "junction"), "junction");
    await expect(checkPath("junction/secret.txt", policy)).rejects.toMatchObject({ code: "permission_denied" });
    await fs.symlink(path.join(fixture, "missing"), path.join(root, "dangling"), "junction");
    await expect(checkPath("dangling/new.txt", policy)).rejects.toMatchObject({ code: "permission_denied" });
    await fs.link(path.join(control, "secret.txt"), path.join(root, "hardlink.txt"));
    await expect(checkPath("hardlink.txt", policy)).rejects.toMatchObject({ code: "permission_denied" });
    expect(await fs.readFile(path.join(control, "secret.txt"), "utf8")).toBe("private fixture");
  });

  it("rejects replaced directory anchors and non-directory parents", async () => {
    await fs.rename(root, `${root}-original`); await fs.symlink(control, root, "junction");
    await expect(resolveConfigPath(config, path.join(root, "secret.txt"))).rejects.toMatchObject({ code: "path_changed" });
    await fs.rm(root); await fs.rename(`${root}-original`, root);
    await expect(resolveConfigPath(config, path.join(root, "hello.txt", "child"))).rejects.toMatchObject({ code: "invalid_path" });
  });

  it("gates private resolution to offline sandbox configurations and preserves read-only protection", async () => {
    for (const changed of [{ sandboxed: false }, { network: true }, { preset: "full_access" }, { privateWindowsPaths: "true" }]) {
      await expect(parseToolHostConfig({ protocolVersion: 1, config: { ...config, ...changed } })).rejects.toMatchObject({ code: "invalid_params" });
    }
    const policy = await createPolicy({ ...config, preset: "read_only" });
    await expect(checkPath("hello.txt", policy, true)).rejects.toMatchObject({ code: "permission_denied" });
    expect(fs.realpath).not.toHaveBeenCalled();
  });

  it("keeps the ordinary resolver and omits the field when the private flag is false", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.realpath).mockImplementation(actual.realpath);
    const parsed = await parseToolHostConfig({ protocolVersion: 1, config: { ...config, privateWindowsPaths: false } });
    expect(parsed).not.toHaveProperty("privateWindowsPaths");
    expect(fs.realpath).toHaveBeenCalled();
    const policy = await createPolicy(parsed);
    expect((await readBounded("hello.txt", policy, 1024)).bytes.toString()).toBe("hello\n");
  });
});
