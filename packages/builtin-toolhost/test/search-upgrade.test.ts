// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { createPolicy, type FilePolicy } from "../src/files-policy.ts";
import { findFiles } from "../src/files-search.ts";
import { grepFiles } from "../src/files-grep.ts";
import { MAX_READ_BYTES, type ToolHostConfig } from "../src/protocol.ts";

let base: string;
let root: string;
let config: ToolHostConfig;
let policy: FilePolicy;

async function put(path: string, content = "needle\n"): Promise<void> {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

const names = (paths: string[]): string[] => paths.map(path => relative(root, path).split(sep).join("/")).sort();

/** A process watchdog keeps a regression in main-thread matching from hanging Vitest. */
async function guardedSearch(args: Record<string, unknown>, mode: "find" | "grep" = "find", abortAfterMs?: number): Promise<{ code: string; ticks: number }> {
  const source = `
    (async () => {
      const { createPolicy } = await import(${JSON.stringify(new URL("../src/files-policy.ts", import.meta.url).href)});
      const { findFiles } = await import(${JSON.stringify(new URL("../src/files-search.ts", import.meta.url).href)});
      const { grepFiles } = await import(${JSON.stringify(new URL("../src/files-grep.ts", import.meta.url).href)});
      const policy = await createPolicy(${JSON.stringify(config)});
      const controller = new AbortController();
      let ticks = 0;
      const heartbeat = setInterval(() => ticks++, 10);
      const abortTimer = ${abortAfterMs === undefined ? "undefined" : `setTimeout(() => controller.abort(), ${abortAfterMs})`};
      try {
        await ${mode === "find" ? "findFiles" : "grepFiles"}(".", ${JSON.stringify(args)}, policy, controller.signal);
        process.stdout.write(JSON.stringify({ code: "completed", ticks }));
      } catch (error) {
        process.stdout.write(JSON.stringify({ code: error.code ?? "unexpected", ticks }));
      } finally { clearInterval(heartbeat); clearTimeout(abortTimer); }
    })().catch(error => { process.stderr.write(String(error)); process.exitCode = 1; });
  `;
  return new Promise((resolveResult, rejectResult) => {
    const child = spawn(process.execPath, ["--eval", source], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    let errors = "";
    let timedOut = false;
    const watchdog = setTimeout(() => { timedOut = true; child.kill(); }, 7000);
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { errors += String(chunk); });
    child.on("error", error => { clearTimeout(watchdog); rejectResult(error); });
    child.on("close", code => {
      clearTimeout(watchdog);
      if (timedOut) { rejectResult(new Error("搜索阻塞了主线程或未回收 worker，子进程超时")); return; }
      if (code !== 0) { rejectResult(new Error(`搜索子进程退出 ${code}: ${errors}`)); return; }
      try { resolveResult(JSON.parse(output)); }
      catch { rejectResult(new Error(`搜索子进程返回无效结果: ${output}; ${errors}`)); }
    });
  });
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "opendots-search-"));
  root = join(base, "work");
  const temporary = join(base, "tmp");
  await Promise.all([mkdir(root), mkdir(temporary)]);
  config = {
    root, tmpDir: temporary, outputDir: join(temporary, "output"), preset: "workspace_write", sandboxed: false,
    network: false, denyRead: [], denyWrite: [], env: {}, commandTimeoutMs: 120_000, maxOutputBytes: 32 * 1024,
  };
  policy = await createPolicy(config);
});

afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("find and grep filters", () => {
  it("find matches basename globs and recursive path globs", async () => {
    await Promise.all([put("a.ts"), put("src/b.ts"), put("src/c.js")]);
    expect(names((await findFiles(".", { pattern: "*.ts" }, policy)).files)).toEqual(["a.ts", "src/b.ts"]);
    expect(names((await findFiles(".", { pattern: "src/**/*.ts" }, policy)).files)).toEqual(["src/b.ts"]);
  });

  it("include filters files, while excluded directories are pruned", async () => {
    await Promise.all([put("src/main.ts"), put("src/main.test.ts"), put("vendor/lib.ts"), put("src/readme.md")]);
    const args = { include: ["**/*.ts"], exclude: ["**/*.test.ts", "vendor/**"] };
    expect(names((await findFiles(".", args, policy)).files)).toEqual(["src/main.ts"]);
    const search = await grepFiles(".", { ...args, pattern: "needle" }, policy);
    expect(names(search.matches.map(match => match.path))).toEqual(["src/main.ts"]);
    expect(search.filesScanned).toBe(1);
  });

  it("hides dot files and directories by default and includes them on request", async () => {
    await Promise.all([put(".env.example"), put(".config/x.ts"), put("main.ts")]);
    expect(names((await findFiles(".", {}, policy)).files)).toEqual(["main.ts"]);
    expect(names((await findFiles(".", { hidden: true }, policy)).files)).toEqual([".config/x.ts", ".env.example", "main.ts"]);
    expect((await grepFiles(".", { pattern: "needle", hidden: true }, policy)).matches).toHaveLength(3);
  });

  it("respects root and nested gitignore rules, including lower-scope negation", async () => {
    await Promise.all([
      put(".gitignore", "*.log\nbuild/\n"), put("keep.ts"), put("root.log"), put("build/generated.ts"),
      put("src/.gitignore", "!keep.log\nlocal.ts\n"), put("src/keep.log"), put("src/drop.log"), put("src/local.ts"),
    ]);
    expect(names((await findFiles(".", {}, policy)).files)).toEqual(["keep.ts", "src/keep.log"]);
    expect(names((await findFiles("src", {}, policy)).files)).toEqual(["src/keep.log"]);
    const unfiltered = await findFiles(".", { gitignore: false }, policy);
    expect(unfiltered.files).toHaveLength(6);
  });

  it("a negation cannot resurrect a file inside a pruned ignored directory", async () => {
    await Promise.all([put(".gitignore", "ignored/\n!ignored/keep.ts\n"), put("ignored/.gitignore", "!keep.ts\n"), put("ignored/keep.ts"), put("keep.ts")]);
    expect(names((await findFiles(".", {}, policy)).files)).toEqual(["keep.ts"]);
    expect((await findFiles("ignored", {}, policy)).files).toEqual([]);
  });

  it("does not follow directory symlinks or Windows junctions, even inside root", async () => {
    await put("actual/note.ts");
    await symlink(join(root, "actual"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    expect(names((await findFiles(".", {}, policy)).files)).toEqual(["actual/note.ts"]);
    expect((await grepFiles(".", { pattern: "needle" }, policy)).matches).toHaveLength(1);
    await expect(findFiles("alias", {}, policy)).rejects.toMatchObject({ code: "invalid_path" });
    await expect(grepFiles("alias/note.ts", { pattern: "needle" }, policy)).rejects.toMatchObject({ code: "invalid_path" });
  });

  it.skipIf(process.platform === "win32")("does not follow file symlinks or a symlinked gitignore", async () => {
    await put("main.ts");
    const outside = join(base, "ignore-rules");
    await writeFile(outside, "main.ts\n");
    await symlink(outside, join(root, ".gitignore"));
    await symlink(join(root, "main.ts"), join(root, "alias.ts"));
    expect(names((await findFiles(".", { hidden: true }, policy)).files)).toEqual(["main.ts"]);
    expect((await grepFiles(".", { pattern: "needle", hidden: true }, policy)).matches).toHaveLength(1);
  });

  it("never lists denied paths or returns their contents when filters are disabled", async () => {
    await Promise.all([put("denied/secret.ts", "private needle"), put("public.ts")]);
    policy = await createPolicy({ ...config, denyRead: [join(root, "denied")] });
    expect(names((await findFiles(".", { hidden: true, gitignore: false }, policy)).files)).toEqual(["public.ts"]);
    const search = await grepFiles(".", { pattern: "needle", hidden: true, gitignore: false }, policy);
    expect(names(search.matches.map(match => match.path))).toEqual(["public.ts"]);
    expect(JSON.stringify(search)).not.toContain("secret.ts");
    await expect(findFiles("denied", {}, policy)).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("bounds ignore-file reads instead of scanning unbounded rules", async () => {
    await put(".gitignore", "#".repeat(64 * 1024 + 1));
    await expect(findFiles(".", {}, policy)).rejects.toMatchObject({ code: "limit_exceeded" });
    expect((await findFiles(".", { gitignore: false }, policy)).files).toEqual([]);
  });

  it("bounds ignore-rule length and count before compiling matchers", async () => {
    await put(".gitignore", "a".repeat(513));
    await expect(findFiles(".", {}, policy)).rejects.toMatchObject({ code: "limit_exceeded" });
    await put(".gitignore", "a\n".repeat(1025));
    await expect(findFiles(".", {}, policy)).rejects.toMatchObject({ code: "limit_exceeded" });
  });

  it("find observes result limits, depth and pre-cancellation", async () => {
    await Promise.all([put("one.ts"), put("two.ts"), put("sub/deep.ts")]);
    const limited = await findFiles(".", { limit: 1 }, policy);
    expect(limited.files).toHaveLength(1);
    expect(limited.truncated).toBe(true);
    expect(names((await findFiles(".", { depth: 1 }, policy)).files)).toEqual(["one.ts", "two.ts"]);
    await expect(findFiles(".", {}, policy, AbortSignal.abort())).rejects.toMatchObject({ code: "cancelled" });
  });

  it.each([
    { hidden: "yes" }, { gitignore: 1 }, { include: "*.ts" }, { exclude: ["../secret"] },
    { pattern: "{a,b}.ts" }, { pattern: "/absolute/**" }, { pattern: "C:\\secret" }, { include: Array(33).fill("*") },
  ])("rejects invalid filter parameters: %j", async (args) => {
    await expect(findFiles(".", args, policy)).rejects.toMatchObject({ code: "invalid_params" });
  });

  it.each(["find", "grep"] as const)("%s terminates pathological gitignore matching without blocking cancellation timers", async mode => {
    await put(".gitignore", `${"*a".repeat(30)}b\n`);
    await put("a".repeat(200));
    const result = await guardedSearch(mode === "find" ? {} : { pattern: "needle" }, mode);
    expect(result.code).toBe("timeout");
    expect(result.ticks).toBeGreaterThan(10);
  }, 10_000);

  it("cancels pathological ignore matching and then starts a fresh search", async () => {
    await put(".gitignore", `${"*a".repeat(30)}b\n`);
    await put("a".repeat(200));
    expect((await guardedSearch({}, "find", 250)).code).toBe("cancelled");
    expect((await findFiles(".", { gitignore: false }, policy)).files).toHaveLength(1);
  }, 10_000);

  it("bounds hostile glob compilation and matching in a separate worker", async () => {
    await put("a".repeat(200));
    for (const args of [{ pattern: `${"*a".repeat(30)}b` }, { include: [`${"*a".repeat(30)}b`] }, { exclude: [`${"*a".repeat(30)}b`] }]) {
      expect(["completed", "timeout"]).toContain((await guardedSearch(args)).code);
    }
  }, 25_000);
});

describe("grep literal and bounded context", () => {
  it("literal search escapes regex syntax and keeps case-insensitive matching", async () => {
    await put("note.txt", "a.b[0]\naxb0\nA.B[0]\n");
    const result = await grepFiles("note.txt", { pattern: "a.b[0]", literal: true, flags: "i" }, policy);
    expect(result.matches.map(match => match.line)).toEqual([1, 3]);
    expect(result.matches[0]).not.toHaveProperty("contextBefore");
  });

  it("returns numbered context on both sides without changing match counts", async () => {
    await put("note.txt", "before one\nbefore two\nneedle\nafter one\nafter two\n");
    const result = await grepFiles("note.txt", { pattern: "needle", contextLines: 2 }, policy);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({
      line: 3, text: "needle", contextBefore: [{ line: 1, text: "before one" }, { line: 2, text: "before two" }],
      contextAfter: [{ line: 4, text: "after one" }, { line: 5, text: "after two" }],
    });
  });

  it("context at the start of a file never repeats empty lines or negative line numbers", async () => {
    await put("note.txt", "\nneedle\n");
    const result = await grepFiles("note.txt", { pattern: "needle", contextLines: 5 }, policy);
    expect(result.matches[0]?.contextBefore).toEqual([{ line: 1, text: "", lineTruncated: false }]);
    expect(result.matches[0]?.contextAfter).toEqual([]);
  });

  it("counts context in the output budget and keeps UTF-8 intact", async () => {
    await put("note.txt", Array.from({ length: 40 }, () => "needle 字".repeat(150)).join("\n"));
    const result = await grepFiles("note.txt", { pattern: "needle", contextLines: 5, maxMatches: 1000 }, policy);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MAX_READ_BYTES);
    expect(JSON.stringify(result)).not.toContain("\ufffd");
  });

  it.each([{ literal: "true" }, { contextLines: -1 }, { contextLines: 6 }, { contextLines: 1.5 }])("rejects invalid grep options: %j", async (args) => {
    await put("note.txt");
    await expect(grepFiles("note.txt", { pattern: "needle", ...args }, policy)).rejects.toMatchObject({ code: "invalid_params" });
  });
});
