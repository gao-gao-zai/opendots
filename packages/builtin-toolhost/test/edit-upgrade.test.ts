// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileTools } from "../src/files.ts";
import type { ToolHostConfig } from "../src/protocol.ts";

let base: string;
let config: ToolHostConfig;
let tools: ReturnType<typeof createFileTools>;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "opendots-edit-upgrade-"));
  const root = join(base, "work");
  const tmpDir = join(base, "private");
  await Promise.all([mkdir(root), mkdir(tmpDir)]);
  config = { root, tmpDir, outputDir: join(tmpDir, "output"), preset: "workspace_write", sandboxed: false, network: false, denyRead: [], denyWrite: [], env: {}, commandTimeoutMs: 2000, maxOutputBytes: 1024 * 1024 };
  tools = createFileTools(config);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("file-tool edit upgrade integration", () => {
  it("round-trips the raw BOM and original mixed line endings in batch edits", async () => {
    const path = join(config.root, "mixed.txt");
    await writeFile(path, Buffer.from("\uFEFFone\r\ntwo\nthree\r\nfour\n"));
    const result = await tools.call("edit", { path: "mixed.txt", edits: [{ oldText: "one\ntwo", newText: "ONE\nTWO" }, { oldText: "four", newText: "FOUR" }] });
    expect(await readFile(path)).toEqual(Buffer.from("\uFEFFONE\r\nTWO\nthree\r\nFOUR\n"));
    expect(result).toMatchObject({ path, kind: "update", diffTruncated: false, firstChangedLine: 1 });
    expect(result).not.toHaveProperty("content");
  });

  it("keeps legacy oldText/newText callers working and reports a diff", async () => {
    const path = join(config.root, "legacy.txt");
    await writeFile(path, "old\r\nend\r\n");
    const result = await tools.call("edit", { path: "legacy.txt", oldText: "old\nend", newText: "new\nend" });
    expect(await readFile(path, "utf8")).toBe("new\r\nend\r\n");
    expect(result).toMatchObject({ path, kind: "update", bytes: 10, diff: expect.stringContaining("-old\n") });
  });

  it.each([
    { edits: [{ oldText: "one", newText: "ONE" }, { oldText: "missing", newText: "x" }], code: "edit_not_found" },
    { edits: [{ oldText: "one two", newText: "x" }, { oldText: "two", newText: "y" }], code: "edit_overlap" },
    { edits: [{ oldText: "one", newText: "ONE" }, { oldText: "three", newText: "x" }], code: "edit_not_unique" },
  ])("rejects the entire batch before changing the file: $code", async ({ edits, code }) => {
    const path = join(config.root, "original.txt");
    const original = Buffer.from("\uFEFFone two\r\nthree three\n");
    await writeFile(path, original);
    await expect(tools.call("edit", { path: "original.txt", edits })).rejects.toMatchObject({ code });
    expect(await readFile(path)).toEqual(original);
  });

  it("write distinguishes additions and updates and reports both diffs", async () => {
    const path = join(config.root, "written.txt");
    expect(await tools.call("write", { path: "written.txt", content: "hello\n" })).toMatchObject({ path, kind: "add", bytes: 6, diff: expect.stringContaining("+hello\n") });
    expect(await tools.call("write", { path: "written.txt", content: "updated\n" })).toMatchObject({ path, kind: "update", bytes: 8, diff: expect.stringContaining("-hello\n+updated\n") });
    expect(await readFile(path, "utf8")).toBe("updated\n");
  });

  it("read-only preflight performs full edit matching without publishing changes", async () => {
    const path = join(config.root, "checked.txt");
    await writeFile(path, "before\r\n");
    await expect(tools.check("edit", { path: "checked.txt", oldText: "before", newText: "after" })).resolves.toBeUndefined();
    expect(await readFile(path, "utf8")).toBe("before\r\n");
    await writeFile(path, "changed meanwhile\r\n");
    await expect(tools.call("edit", { path: "checked.txt", oldText: "before", newText: "after" })).rejects.toMatchObject({ code: "edit_not_found" });
    expect(await readFile(path, "utf8")).toBe("changed meanwhile\r\n");
  });

  it.each([Buffer.alloc(1024 * 1024 + 1, 65), Buffer.from([0, 255, 1])])("write can still replace a large or binary target while omitting its diff", async (previous) => {
    const target = join(config.root, "replace.dat");
    await writeFile(target, previous);
    const args = { path: "replace.dat", content: "small text\n" };
    await tools.check("write", args);
    expect(await readFile(target)).toEqual(previous);
    expect(await tools.call("write", args)).toMatchObject({ kind: "update", diffTruncated: true });
    expect(await readFile(target, "utf8")).toBe("small text\n");
  });

  it.each(["read_only", "denyRead", "denyWrite"] as const)("approval-shaped parameters cannot override %s", async (boundary) => {
    const path = join(config.root, "blocked.txt");
    await writeFile(path, "original");
    const restricted = createFileTools({ ...config, ...(boundary === "read_only" ? { preset: "read_only" } : { [boundary]: [path] }) });
    const args = { path: "blocked.txt", oldText: "original", newText: "changed", approved: true };
    await expect(restricted.check("edit", args)).rejects.toMatchObject({ code: "permission_denied" });
    await expect(restricted.call("edit", args)).rejects.toMatchObject({ code: "permission_denied" });
    expect(await readFile(path, "utf8")).toBe("original");
  });
});
