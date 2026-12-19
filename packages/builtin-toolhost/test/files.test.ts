// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createFileTools, READ_SCAN_BYTES } from "../src/files.ts";
import { GREP_FILE_BYTES, GREP_LINE_BYTES, GREP_TIMEOUT_MS, GREP_TOTAL_BYTES } from "../src/files-grep.ts";
import { MAX_READ_BYTES, MAX_WRITE_BYTES, type FileToolName, type ToolHostConfig } from "../src/protocol.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

let base: string;
let config: ToolHostConfig;
let tools: ReturnType<typeof createFileTools>;

async function call<T>(name: FileToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  return tools.call(name, args, signal) as Promise<T>;
}

interface Page { path: string; text: string; startLine: number; nextLine: number | null; truncated: boolean }
interface Listing { path: string; entries: Array<{ path: string; type: string }>; truncated: boolean }
interface Search { matches: Array<{ path: string; line: number; text: string; lineTruncated: boolean }>; filesScanned: number; skippedFiles: number; truncated: boolean }

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "opendots-files-"));
  const root = join(base, "work");
  const privateTmp = join(base, "private");
  await Promise.all([root, privateTmp, join(base, "protected"), join(base, "hidden"), join(base, "outside")].map((path) => mkdir(path)));
  config = {
    root, tmpDir: privateTmp, outputDir: join(privateTmp, "output"), preset: "workspace_write", sandboxed: false,
    network: false, denyRead: [join(base, "hidden")], denyWrite: [join(base, "protected")],
    env: {}, commandTimeoutMs: 120_000, maxOutputBytes: 32 * 1024,
  };
  tools = createFileTools(config);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rename).mockImplementation(actual.rename);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("read：根目录、分页和文本上限", () => {
  it("按配置 root 解析相对路径，逐行分页并返回下一行", async () => {
    await writeFile(join(config.root, "note.txt"), "one\ntwo\nthree\nfour\n");
    const first = await call<Page>("read", { path: "note.txt", startLine: 2, maxLines: 2 });
    expect(first).toMatchObject({ path: join(config.root, "note.txt"), text: "two\nthree\n", startLine: 2, nextLine: 4, truncated: true });
    expect(await call<Page>("read", { path: "note.txt", startLine: 4 })).toMatchObject({ text: "four\n", nextLine: null, truncated: false });
    expect(await call<Page>("read", { path: "note.txt", startLine: 20 })).toMatchObject({ text: "", truncated: false });
  });

  it("允许读取工作区之外的普通文件，但拒绝 denyRead", async () => {
    const outside = join(base, "outside", "text");
    const hidden = join(base, "hidden", "secret");
    await Promise.all([writeFile(outside, "public"), writeFile(hidden, "secret")]);
    expect(await call<Page>("read", { path: outside })).toMatchObject({ text: "public" });
    await expect(call("read", { path: hidden })).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("按 UTF-8 字节限制 64 KiB，截断时不返回半个汉字", async () => {
    await writeFile(join(config.root, "long"), "字".repeat(MAX_READ_BYTES));
    const page = await call<Page>("read", { path: "long" });
    expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(MAX_READ_BYTES);
    expect(page.text).toBe("字".repeat(Math.floor(MAX_READ_BYTES / 3)));
    expect(page).toMatchObject({ nextLine: null, truncated: true });
  });

  it.each([Buffer.from([65, 0, 66]), Buffer.from([0xc3, 0x28])])("拒绝二进制或无效 UTF-8：%s", async (bytes) => {
    await writeFile(join(config.root, "binary"), bytes);
    await expect(call("read", { path: "binary" })).rejects.toMatchObject({ code: "binary_file" });
  });

  it("拒绝目录和超出上限的分页参数", async () => {
    await expect(call("read", { path: "." })).rejects.toMatchObject({ code: "invalid_path" });
    await expect(call("read", { path: "x", startLine: 0 })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(call("read", { path: "x", maxLines: 2001 })).rejects.toMatchObject({ code: "invalid_params" });
  });

  it("找不到起始行时最多扫描 8 MiB", async () => {
    await writeFile(join(config.root, "large"), "a".repeat(READ_SCAN_BYTES + 1));
    await expect(call("read", { path: "large", startLine: 2 })).rejects.toMatchObject({ code: "limit_exceeded" });
  });
});

describe("写入边界与原子替换", () => {
  it("创建新文件，并允许写入自己的私有临时目录", async () => {
    expect(await call("write", { path: "new.txt", content: "你好" })).toMatchObject({ path: join(config.root, "new.txt"), bytes: 6, kind: "add", diff: expect.stringContaining("+你好"), diffTruncated: false, firstChangedLine: 1 });
    await call("write", { path: join(config.tmpDir, "scratch"), content: "temp" });
    expect(await readFile(join(config.root, "new.txt"), "utf8")).toBe("你好");
    expect(await readFile(join(config.tmpDir, "scratch"), "utf8")).toBe("temp");
  });

  it("父目录必须存在，不递归创建不明目录", async () => {
    await expect(call("write", { path: "missing/new", content: "no" })).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(config.root)).toEqual([]);
  });

  it("只读档位即使 arguments 声称 approved 也不能写或编辑", async () => {
    await writeFile(join(config.root, "note"), "old");
    tools = createFileTools({ ...config, preset: "read_only" });
    await expect(call("write", { path: "note", content: "changed", approved: true })).rejects.toMatchObject({ code: "permission_denied" });
    await expect(call("edit", { path: "note", oldText: "old", newText: "changed", approved: true })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await readFile(join(config.root, "note"), "utf8")).toBe("old");
  });

  it("普通可写档拒绝根之外；完全访问仍拒绝受保护目录", async () => {
    const outside = join(base, "outside", "new");
    await expect(call("write", { path: outside, content: "no" })).rejects.toMatchObject({ code: "permission_denied" });
    tools = createFileTools({ ...config, preset: "full_access" });
    await call("write", { path: outside, content: "yes" });
    for (const name of ["protected", "hidden"]) {
      await expect(call("write", { path: join(base, name, "new"), content: "no" })).rejects.toMatchObject({ code: "permission_denied" });
    }
    expect(await readFile(outside, "utf8")).toBe("yes");
  });

  it("相邻路径前缀不会被误判为受保护子目录", async () => {
    await mkdir(join(base, "hidden-next"));
    tools = createFileTools({ ...config, preset: "full_access" });
    await call("write", { path: join(base, "hidden-next", "ok"), content: "ok" });
    expect(await call<Page>("read", { path: join(base, "hidden-next", "ok") })).toMatchObject({ text: "ok" });
  });

  it("按字节限制 write/edit 的最终文件，并保留原内容", async () => {
    await writeFile(join(config.root, "note"), "old");
    await expect(call("write", { path: "note", content: "字".repeat(Math.ceil(MAX_WRITE_BYTES / 3)) })).rejects.toMatchObject({ code: "limit_exceeded" });
    await expect(call("edit", { path: "note", oldText: "old", newText: "x".repeat(MAX_WRITE_BYTES + 1) })).rejects.toMatchObject({ code: "limit_exceeded" });
    expect(await readFile(join(config.root, "note"), "utf8")).toBe("old");
    await call("write", { path: "exact", content: "x".repeat(MAX_WRITE_BYTES) });
    expect((await stat(join(config.root, "exact"))).size).toBe(MAX_WRITE_BYTES);
  });

  it("rename 提交失败也不截断原文件，且删除临时文件", async () => {
    const path = join(config.root, "note");
    await writeFile(path, "original");
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    await expect(call("write", { path: "note", content: "replacement" })).rejects.toMatchObject({ code: "ENOSPC" });
    expect(await readFile(path, "utf8")).toBe("original");
    expect(await readdir(config.root)).toEqual(["note"]);
  });

  it.skipIf(process.platform === "win32")("覆盖已有脚本保留其执行权限", async () => {
    const path = join(config.root, "script");
    await writeFile(path, "old");
    await chmod(path, 0o755);
    await call("write", { path: "script", content: "new" });
    expect((await stat(path)).mode & 0o777).toBe(0o755);
  });

  it("精确替换必须唯一且非空，重叠命中也拒绝", async () => {
    await writeFile(join(config.root, "note"), "before UNIQUE after");
    await call("edit", { path: "note", oldText: "UNIQUE", newText: "changed" });
    expect(await readFile(join(config.root, "note"), "utf8")).toBe("before changed after");
    await expect(call("edit", { path: "note", oldText: "", newText: "x" })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(call("edit", { path: "note", oldText: "missing", newText: "x" })).rejects.toMatchObject({ code: "edit_not_found" });
    await writeFile(join(config.root, "note"), "aaa");
    await expect(call("edit", { path: "note", oldText: "aa", newText: "x" })).rejects.toMatchObject({ code: "edit_not_unique" });
    expect(await readFile(join(config.root, "note"), "utf8")).toBe("aaa");
  });
});

describe.skipIf(process.platform === "win32")("符号链接边界", () => {
  it("不能通过硬链接别名读取或 grep 拒绝读取的文件", async () => {
    const hidden = join(base, "hidden", "credential");
    await writeFile(hidden, "private marker");
    await link(hidden, join(config.root, "hard-alias"));
    await expect(call("read", { path: "hard-alias" })).rejects.toMatchObject({ code: "permission_denied" });
    await expect(call("edit", { path: "hard-alias", oldText: "private", newText: "leaked" })).rejects.toMatchObject({ code: "permission_denied" });
    const search = await call<Search>("grep", { pattern: "private" });
    expect(search.matches).toEqual([]);
    expect(search.skippedFiles).toBe(1);
    expect(await readFile(hidden, "utf8")).toBe("private marker");
  });

  it("目录链接不能使新文件或编辑逃出写根", async () => {
    const outside = join(base, "outside", "note");
    await writeFile(outside, "original");
    await symlink(join(base, "outside"), join(config.root, "escape"));
    await expect(call("write", { path: "escape/new", content: "no" })).rejects.toMatchObject({ code: "permission_denied" });
    await expect(call("edit", { path: "escape/note", oldText: "original", newText: "no" })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await readFile(outside, "utf8")).toBe("original");
  });

  it("实际目标和 deny 清单本身都解析符号链接", async () => {
    const hidden = join(base, "hidden", "secret");
    await writeFile(hidden, "private marker");
    await symlink(hidden, join(config.root, "alias"));
    await expect(call("read", { path: "alias" })).rejects.toMatchObject({ code: "permission_denied" });
    await symlink(join(base, "outside"), join(config.root, "blocked-alias"));
    tools = createFileTools({ ...config, preset: "full_access", denyRead: [join(config.root, "blocked-alias")] });
    await expect(call("write", { path: join(base, "outside", "new"), content: "no" })).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("可写范围里的正常链接保留链接并原子更新实际文件", async () => {
    await writeFile(join(config.root, "actual"), "old");
    await symlink(join(config.root, "actual"), join(config.root, "link"));
    await call("write", { path: "link", content: "new" });
    expect((await lstat(join(config.root, "link"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(config.root, "actual"), "utf8")).toBe("new");
  });

  it("拒绝悬空链接，不把它替换成一个新文件", async () => {
    await symlink(join(config.root, "missing"), join(config.root, "dangling"));
    await expect(call("write", { path: "dangling", content: "no" })).rejects.toMatchObject({ code: "invalid_path" });
    expect((await lstat(join(config.root, "dangling"))).isSymbolicLink()).toBe(true);
  });
});

describe("list/grep 的范围与资源限制", () => {
  it("list 即使条目数没到上限，也会限制路径输出的总字节", async () => {
    await Promise.all(Array.from({ length: 300 }, (_, i) => writeFile(join(config.root, `${i}-${"x".repeat(200)}`), "")));
    const result = await call<Listing>("list", { limit: 1000 });
    expect(result.entries.length).toBeLessThan(300);
    expect(result.entries.reduce((sum, entry) => sum + Buffer.byteLength(entry.path) + 48, 0)).toBeLessThanOrEqual(MAX_READ_BYTES);
    expect(result.truncated).toBe(true);
  });

  it("list 遵守深度、数量限制，不递归目录软链接", async () => {
    await mkdir(join(config.root, "sub"));
    await writeFile(join(config.root, "sub", "deep"), "match");
    await writeFile(join(config.root, "top"), "match");
    if (process.platform !== "win32") await symlink(config.root, join(config.root, "cycle"));
    const shallow = await call<Listing>("list", {});
    expect(shallow.entries.some((entry) => basename(entry.path) === "deep")).toBe(false);
    const deep = await call<Listing>("list", { depth: 16 });
    expect(deep.entries.filter((entry) => basename(entry.path) === "deep")).toHaveLength(1);
    const limited = await call<Listing>("list", { depth: 16, limit: 1 });
    expect(limited.entries).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });

  it("list 和 grep 都不泄漏 denyRead 的内容和路径", async () => {
    const denied = join(config.root, "secret-name");
    await mkdir(denied);
    await writeFile(join(denied, "password"), "needle");
    await writeFile(join(config.root, "public"), "needle");
    config.denyRead.push(denied);
    if (process.platform !== "win32") await symlink(denied, join(config.root, "hidden-alias"));
    const listing = await call<Listing>("list", { depth: 8 });
    expect(JSON.stringify(listing)).not.toContain("secret-name");
    expect(JSON.stringify(listing)).not.toContain("hidden-alias");
    const search = await call<Search>("grep", { pattern: "needle" });
    expect(search.matches.map((match) => basename(match.path))).toEqual(["public"]);
    expect(JSON.stringify(search)).not.toContain("password");
    await expect(call("grep", { path: denied, pattern: "needle" })).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("grep 返回行号，支持 i 标志并限制匹配数", async () => {
    await writeFile(join(config.root, "note"), "no\nNeedle\nneedle\nneedle\n");
    const search = await call<Search>("grep", { path: "note", pattern: "needle", flags: "i", maxMatches: 2 });
    expect(search.matches.map(({ line, text }) => ({ line, text }))).toEqual([{ line: 2, text: "Needle" }, { line: 3, text: "needle" }]);
    expect(search.truncated).toBe(true);
  });

  it("grep 有文件数、单文件字节、单行字节和输出字节上限", async () => {
    await writeFile(join(config.root, "a"), "x\nx\n");
    await writeFile(join(config.root, "b"), "x\n");
    const files = await call<Search>("grep", { pattern: "x", maxFiles: 1 });
    expect(files.filesScanned).toBe(1);
    expect(files.truncated).toBe(true);
    await writeFile(join(config.root, "huge"), "x".repeat(GREP_FILE_BYTES + 1));
    const huge = await call<Search>("grep", { path: "huge", pattern: "x" });
    expect(huge).toMatchObject({ matches: [], skippedFiles: 1, truncated: true });
    await writeFile(join(config.root, "long-lines"), ("x".repeat(GREP_LINE_BYTES * 2) + "\n").repeat(20));
    const lines = await call<Search>("grep", { path: "long-lines", pattern: "x", maxMatches: 100 });
    expect(lines.matches.length).toBeGreaterThan(0);
    expect(lines.matches.every((match) => Buffer.byteLength(match.text) <= GREP_LINE_BYTES && match.lineTruncated)).toBe(true);
    expect(lines.matches.reduce((sum, match) => sum + Buffer.byteLength(match.path) + Buffer.byteLength(match.text) + 64, 0)).toBeLessThanOrEqual(MAX_READ_BYTES);
    expect(lines.truncated).toBe(true);
  });

  it("grep 的总扫描字节也包括二进制文件", async () => {
    const count = GREP_TOTAL_BYTES / GREP_FILE_BYTES + 1;
    await Promise.all(Array.from({ length: count }, (_, i) => writeFile(join(config.root, `binary-${i}`), Buffer.alloc(GREP_FILE_BYTES))));
    const result = await call<Search>("grep", { pattern: "x", maxFiles: 100 });
    expect(result.filesScanned).toBe(count - 1);
    expect(result.skippedFiles).toBe(count - 1);
    expect(result).toMatchObject({ matches: [], truncated: true });
  });

  it("grep 的长行限制不会切坏 UTF-8 或超出字节上限", async () => {
    await writeFile(join(config.root, "unicode"), "字".repeat(GREP_LINE_BYTES));
    const result = await call<Search>("grep", { path: "unicode", pattern: "字" });
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.text).toBe("字".repeat(Math.floor(GREP_LINE_BYTES / 3)));
    expect(result.matches[0]?.lineTruncated).toBe(true);
    expect(result.truncated).toBe(true);
  });

  it.each([{ pattern: "[" }, { pattern: "x", flags: "ii" }, { pattern: "x", flags: "g" }, { pattern: "x".repeat(513) }])("即使空目录也拒绝无效正则参数：%j", async (args) => {
    await expect(call("grep", args)).rejects.toMatchObject({ code: "invalid_params" });
  });

  it("恶意回溯不阻塞宿主，取消会立即结束 worker", async () => {
    await writeFile(join(config.root, "evil"), "a".repeat(4000) + "!");
    const controller = new AbortController();
    const pending = expect(call("grep", { path: "evil", pattern: "(a+)+$" }, controller.signal)).rejects.toMatchObject({ code: "cancelled" });
    let ticks = 0;
    const heartbeat = setInterval(() => ticks++, 5);
    try {
      await delay(100);
      expect(ticks).toBeGreaterThan(0);
      controller.abort();
      await pending;
    } finally { clearInterval(heartbeat); }
  });

  it("恶意回溯达到总截止时间会被终止", async () => {
    await writeFile(join(config.root, "evil"), "a".repeat(4000) + "!");
    await expect(call("grep", { path: "evil", pattern: "(a+)+$" })).rejects.toMatchObject({ code: "timeout" });
  }, GREP_TIMEOUT_MS + 4000);

  it("已取消的调用不会读取或写入任何文件", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(call("write", { path: "new", content: "no" }, controller.signal)).rejects.toMatchObject({ code: "cancelled" });
    await expect(call("read", { path: "missing" }, controller.signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(await readdir(config.root)).toEqual([]);
  });
});
