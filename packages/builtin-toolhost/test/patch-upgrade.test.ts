// SPDX-License-Identifier: GPL-3.0-or-later
import { access, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileTools } from "../src/files.ts";
import { ToolHost } from "../src/host.ts";
import type { ToolHostConfig } from "../src/protocol.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

let base: string;
let config: ToolHostConfig;
let tools: ReturnType<typeof createFileTools>;
const hosts: ToolHost[] = [];
const patch = (...lines: string[]): string => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "opendots-patch-upgrade-"));
  const root = join(base, "work");
  const tmpDir = join(base, "private");
  await Promise.all([mkdir(root), mkdir(tmpDir)]);
  config = { root, tmpDir, outputDir: join(tmpDir, "output"), preset: "workspace_write", sandboxed: false, network: false, denyRead: [], denyWrite: [], env: {}, commandTimeoutMs: 2000, maxOutputBytes: 1024 * 1024 };
  tools = createFileTools(config);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rename).mockImplementation(actual.rename);
});
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()));
  await rm(base, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("multi-file patch file-tool integration", () => {
  it("preflights all files then adds nested parents and updates a BOM/CRLF file", async () => {
    const original = join(config.root, "existing.txt");
    await writeFile(original, Buffer.from("\uFEFFfirst\r\nold\r\nlast\r\n"));
    const args = { patch: patch("*** Add File: nested/deeper/added.txt", "+new file", "*** Update File: existing.txt", "@@", " first", "-old", "+new", " last") };
    await tools.check("patch", args);
    expect(await readFile(original)).toEqual(Buffer.from("\uFEFFfirst\r\nold\r\nlast\r\n"));
    await expect(access(join(config.root, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
    const result = await tools.call("patch", args);
    expect(result).toMatchObject({ atomic: false, files: [{ path: join(config.root, "nested", "deeper", "added.txt"), kind: "add", diff: expect.stringContaining("+new file") }, { path: original, kind: "update", diff: expect.stringContaining("-old\n+new\n") }] });
    expect(await readFile(join(config.root, "nested", "deeper", "added.txt"), "utf8")).toBe("new file\n");
    expect(await readFile(original)).toEqual(Buffer.from("\uFEFFfirst\r\nnew\r\nlast\r\n"));
  });

  it("a later missing match prevents every earlier addition or update", async () => {
    const original = join(config.root, "existing.txt");
    await writeFile(original, "original\n");
    const args = { patch: patch("*** Add File: nested/new.txt", "+new", "*** Update File: existing.txt", "@@", "-missing", "+changed") };
    await expect(tools.call("patch", args)).rejects.toMatchObject({ code: "edit_not_found" });
    expect(await readFile(original, "utf8")).toBe("original\n");
    expect(await readdir(config.root)).toEqual(["existing.txt"]);
  });

  it("bounds repeated-line hunk matching before publishing earlier patch operations", async () => {
    const original = "same\n".repeat(8192) + "end\n";
    await writeFile(join(config.root, "repeated.txt"), original);
    const text = patch("*** Add File: first.txt", "+first", "*** Update File: repeated.txt", "@@", ...Array.from({ length: 4096 }, () => " same"), "-missing", "+changed");
    await expect(tools.call("patch", { patch: text })).rejects.toMatchObject({ code: "limit_exceeded" });
    expect(await readFile(join(config.root, "repeated.txt"), "utf8")).toBe(original);
    expect(await readdir(config.root)).toEqual(["repeated.txt"]);
  });

  it("rejects repeated targets and ancestor conflicts without writing", async () => {
    for (const paths of [["same.txt", "same.txt"], ["parent", "parent/child.txt"], ["parent/child.txt", "parent"]]) {
      await expect(tools.call("patch", { patch: patch(`*** Add File: ${paths[0]}`, "+first", `*** Add File: ${paths[1]}`, "+second") })).rejects.toMatchObject({ code: "invalid_params" });
      expect(await readdir(config.root)).toEqual([]);
    }
  });

  it("recognizes directory-link aliases as duplicate canonical targets", async () => {
    await mkdir(join(config.root, "real"));
    await writeFile(join(config.root, "real", "note"), "original\n");
    await symlink(join(config.root, "real"), join(config.root, "alias"), process.platform === "win32" ? "junction" : "dir");
    const args = { patch: patch("*** Update File: real/note", "@@", "-original", "+first", "*** Update File: alias/note", "@@", "-original", "+second") };
    await expect(tools.call("patch", args)).rejects.toMatchObject({ code: "invalid_params" });
    expect(await readFile(join(config.root, "real", "note"), "utf8")).toBe("original\n");
  });

  it.each(["read_only", "denyRead", "denyWrite"] as const)("never lets approval-shaped arguments override %s", async (boundary) => {
    const target = join(config.root, "blocked.txt");
    await writeFile(target, "original\n");
    const restricted = createFileTools({ ...config, ...(boundary === "read_only" ? { preset: "read_only" } : { [boundary]: [target] }) });
    const args = { patch: patch("*** Add File: first.txt", "+first", "*** Update File: blocked.txt", "@@", "-original", "+changed"), approved: true };
    await expect(restricted.check("patch", args)).rejects.toMatchObject({ code: "permission_denied" });
    await expect(restricted.call("patch", args)).rejects.toMatchObject({ code: "permission_denied" });
    expect(await readFile(target, "utf8")).toBe("original\n");
    await expect(access(join(config.root, "first.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cannot create parents through a link out of the writable workspace", async () => {
    const outside = join(base, "outside");
    await mkdir(outside);
    await symlink(outside, join(config.root, "escape"), process.platform === "win32" ? "junction" : "dir");
    await expect(tools.call("patch", { patch: patch("*** Add File: escape/deep/new.txt", "+no") })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await readdir(outside)).toEqual([]);
  });

  it("rejects hard-link updates before any prior addition can be written", async () => {
    const source = join(base, "credential");
    await writeFile(source, "private\n");
    await link(source, join(config.root, "hard-alias"));
    await expect(tools.call("patch", { patch: patch("*** Add File: first.txt", "+first", "*** Update File: hard-alias", "@@", "-private", "+leak") })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await readFile(source, "utf8")).toBe("private\n");
    await expect(access(join(config.root, "first.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    "", "*** Begin Patch\n*** End Patch", patch("*** Add File: ../escape", "+x"),
    patch("*** Add File: C:/escape", "+x"), patch("*** Add File: nested\\escape", "+x"),
    patch("*** Add File: note", "missing plus"), patch("*** Update File: note", "@@", " context only"),
  ])("parse errors cannot publish files: %j", async (text) => {
    await expect(tools.call("patch", { patch: text })).rejects.toMatchObject({ code: "invalid_params" });
    expect(await readdir(config.root)).toEqual([]);
  });

  it("reports committed files if a later atomic rename fails", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (to === join(config.root, "second.txt")) throw Object.assign(new Error("simulated rename failure"), { code: "EIO" });
      return actual.rename(from, to);
    });
    const error: unknown = await tools.call("patch", { patch: patch("*** Add File: first.txt", "+first", "*** Add File: second.txt", "+second") }).then(() => null, error => error);
    expect(error).toMatchObject({ code: "patch_partial", message: expect.stringContaining("first.txt") });
    expect(await readFile(join(config.root, "first.txt"), "utf8")).toBe("first\n");
    expect(await readdir(config.root)).toEqual(["first.txt"]);
  });

  it.skipIf(process.platform === "win32")("supports Delete and Move with explicit per-file result metadata", async () => {
    await writeFile(join(config.root, "delete.txt"), "delete\n");
    await writeFile(join(config.root, "move.txt"), "move\n");
    const result = await tools.call("patch", { patch: patch("*** Delete File: delete.txt", "*** Update File: move.txt", "*** Move to: nested/moved.txt", "@@", "-move", "+moved") });
    expect(result).toMatchObject({ atomic: false, files: expect.arrayContaining([
      expect.objectContaining({ path: join(config.root, "delete.txt"), kind: "delete", bytes: 0, diff: expect.any(String) }),
      expect.objectContaining({ path: join(config.root, "move.txt"), kind: "delete", bytes: 0, diff: expect.any(String) }),
      expect.objectContaining({ path: join(config.root, "nested", "moved.txt"), kind: "add", bytes: 6, diff: expect.any(String) }),
    ]) });
    await expect(access(join(config.root, "delete.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(config.root, "move.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(config.root, "nested", "moved.txt"), "utf8")).toBe("moved\n");
  });

  it.skipIf(process.platform === "win32")("Delete and Move never resolve a final symlink into deletion of its target", async () => {
    await writeFile(join(config.root, "target.txt"), "target\n");
    await symlink(join(config.root, "target.txt"), join(config.root, "alias.txt"));
    for (const operation of [["*** Delete File: alias.txt"], ["*** Update File: alias.txt", "*** Move to: moved.txt"]]) {
      await expect(tools.call("patch", { patch: patch("*** Add File: first.txt", "+first", ...operation) })).rejects.toMatchObject({ code: "invalid_path" });
      expect(await readFile(join(config.root, "target.txt"), "utf8")).toBe("target\n");
      await expect(access(join(config.root, "first.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it.skipIf(process.platform !== "win32")("private Windows mode denies Delete/Move before even a preceding Add", async () => {
    await writeFile(join(config.root, "existing.txt"), "original\n");
    const privateTools = createFileTools({ ...config, sandboxed: true, privateWindowsPaths: true });
    for (const operation of [["*** Delete File: existing.txt"], ["*** Update File: existing.txt", "*** Move to: moved.txt"]]) {
      const args = { patch: patch("*** Add File: first.txt", "+first", ...operation), approved: true };
      await expect(privateTools.check("patch", args)).rejects.toMatchObject({ code: "permission_denied", message: expect.stringContaining("未执行任何写入") });
      await expect(privateTools.call("patch", args)).rejects.toMatchObject({ code: "permission_denied" });
      expect(await readdir(config.root)).toEqual(["existing.txt"]);
    }
  });

  it.skipIf(process.platform !== "win32")("private Windows mode rejects even an in-workspace junction", async () => {
    await mkdir(join(config.root, "real"));
    await symlink(join(config.root, "real"), join(config.root, "alias"), "junction");
    const privateTools = createFileTools({ ...config, sandboxed: true, privateWindowsPaths: true });
    await expect(privateTools.call("patch", { patch: patch("*** Add File: alias/new.txt", "+no") })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await readdir(join(config.root, "real"))).toEqual([]);
  });
});

interface RpcResponse { id: unknown; result?: unknown; error?: { code: number; message: string; data?: { code: string } } }
async function setupHost(overrides: Partial<ToolHostConfig> = {}) {
  const messages: RpcResponse[] = [];
  const host = new ToolHost(message => messages.push(message as unknown as RpcResponse));
  hosts.push(host);
  const call = (id: number, method: string, params: unknown) => host.handle({ jsonrpc: "2.0", id, method, params });
  await call(1, "initialize", { protocolVersion: 1, config: { ...config, preset: "ask", ...overrides } });
  expect(messages.at(-1)).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
  return { messages, call };
}

describe("tool.check private RPC", () => {
  it("can preflight under ask without writing or granting approval to a later call", async () => {
    const { call, messages } = await setupHost();
    const params = { name: "patch", arguments: { patch: patch("*** Add File: nested/note.txt", "+new") } };
    await call(2, "tool.check", params);
    expect(messages.at(-1)).toMatchObject({ id: 2, result: { allowed: true } });
    expect(await readdir(config.root)).toEqual([]);
    await call(3, "tool.call", params);
    expect(messages.at(-1)?.error?.data?.code).toBe("approval_required");
    await call(4, "tool.call", { ...params, arguments: { ...params.arguments, approved: true } });
    expect(messages.at(-1)?.error?.data?.code).toBe("approval_required");
    expect(await readdir(config.root)).toEqual([]);
    await call(5, "tool.call", { ...params, approved: true });
    expect(messages.at(-1)?.error).toBeUndefined();
    expect(await readFile(join(config.root, "nested", "note.txt"), "utf8")).toBe("new\n");
  });

  it("returns an explicit hard-denial reason that outer approved cannot bypass", async () => {
    const { call, messages } = await setupHost({ denyWrite: [join(config.root, "blocked.txt")] });
    const params = { name: "patch", arguments: { patch: patch("*** Add File: first.txt", "+first", "*** Add File: blocked.txt", "+no") }, approved: true };
    await call(2, "tool.check", params);
    expect(messages.at(-1)?.error).toMatchObject({ message: expect.stringContaining("不允许写入"), data: { code: "permission_denied" } });
    await call(3, "tool.call", params);
    expect(messages.at(-1)?.error?.data?.code).toBe("permission_denied");
    expect(await readdir(config.root)).toEqual([]);
  });

  it("read_only hard policy still applies to both preflight and approved calls", async () => {
    const { call, messages } = await setupHost({ preset: "read_only" });
    const params = { name: "patch", arguments: { patch: patch("*** Add File: note.txt", "+no") }, approved: true };
    await call(2, "tool.check", params);
    expect(messages.at(-1)?.error).toMatchObject({ message: expect.stringContaining("只读"), data: { code: "permission_denied" } });
    await call(3, "tool.call", params);
    expect(messages.at(-1)?.error?.data?.code).toBe("permission_denied");
    expect(await readdir(config.root)).toEqual([]);
  });
});
