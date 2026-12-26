// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildToolHost } from "../scripts/build-lib.ts";
import { MAX_REQUEST_BYTES } from "../src/protocol.ts";
import { buildSandboxLaunch, probeSandboxLaunch, spawnSandboxLaunch } from "../src/sandbox.ts";

interface Message { id: unknown; result?: unknown; error?: { code: number; data?: { code: string } } }
let buildDir: string, artifact: string;
const roots: string[] = [], clients: Client[] = [];
beforeAll(async () => {
  buildDir = await mkdtemp(path.join(tmpdir(), "od-toolhost-build-"));
  artifact = (await buildToolHost(buildDir)).file;
}, 30_000);
afterAll(async () => { if (buildDir) await rm(buildDir, { recursive: true, force: true }); });
afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => {
    if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill("SIGTERM");
    await client.exited;
  }));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
class Client {
  child: ChildProcessWithoutNullStreams;
  exited: Promise<number | null>;
  messages: Message[] = [];
  stderr = "";
  #closed = false;
  #tail = "";
  constructor(file: string, cwd: string, child?: ChildProcessWithoutNullStreams) {
    this.child = child ?? spawn(process.execPath, [file], { cwd, env: { PATH: process.env.PATH, HOME: cwd, SystemRoot: process.env.SystemRoot }, stdio: "pipe" });
    this.child.stdout.setEncoding("utf8").on("data", (text: string) => {
      this.#tail += text;
      for (;;) {
        const end = this.#tail.indexOf("\n"); if (end < 0) break;
        this.messages.push(JSON.parse(this.#tail.slice(0, end)) as Message); this.#tail = this.#tail.slice(end + 1);
      }
    });
    this.child.stderr.on("data", (b: Buffer) => { this.stderr += b.toString(); });
    this.exited = new Promise((resolve, reject) => {
      this.child.once("error", reject);
      this.child.once("close", (code) => { this.#closed = true; resolve(code); });
    });
    clients.push(this);
  }
  request(id: number, method: string, params?: unknown): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  }
  send(id: number, method: string, params?: unknown): Promise<Message> {
    this.request(id, method, params);
    return this.response(id);
  }
  async response(id: unknown): Promise<Message> {
    await until(() => {
      if (this.messages.some((m) => m.id === id)) return true;
      if (this.#closed) {
        throw new Error(`工具宿主在响应 ${id} 前退出（${this.child.exitCode ?? this.child.signalCode}）：${this.stderr.slice(-500)}`);
      }
      return false;
    }, process.env.OPENDOTS_SLOW_SANDBOX === "1" ? 30_000 : 5000);
    return this.messages.find((m) => m.id === id)!;
  }
}
async function until(check: () => boolean | Promise<boolean>, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await check())) { if (Date.now() > deadline) throw new Error("等待子进程状态超时"); await new Promise((resolve) => setTimeout(resolve, 10)); }
}
async function paths() {
  const root = await mkdtemp(path.join(tmpdir(), "od-toolhost-cli-")); roots.push(root);
  const work = path.join(root, "work"), privateDir = path.join(root, "private"); await mkdir(work); await mkdir(privateDir);
  // 单独复制 mjs，在没有源码、node_modules、map 的目录运行。
  const file = path.join(root, "toolhost.mjs"); await copyFile(artifact, file);
  const config = { root: work, tmpDir: privateDir, outputDir: path.join(privateDir, "output"), preset: "workspace_write", sandboxed: false, network: false, denyRead: [], denyWrite: [], env: { PATH: "/usr/bin:/bin", HOME: root }, commandTimeoutMs: 5000, maxOutputBytes: 1024 * 1024 };
  return { root, work, file, config };
}
async function fixture() {
  const { root, work, file, config } = await paths();
  const client = new Client(file, root);
  expect(await client.send(1, "initialize", { protocolVersion: 1, config })).toMatchObject({ result: { protocolVersion: 1 } });
  return { root, work, client };
}
describe("工具宿主单文件进程", () => {
  it("独立产物包含搜索依赖、批量编辑和 patch，预检不写入", async () => {
    const { client, work } = await fixture();
    await writeFile(path.join(work, "source.txt"), Buffer.from("\uFEFFone\r\ntwo\r\n"));
    await writeFile(path.join(work, ".gitignore"), "ignored.txt\n");
    await writeFile(path.join(work, "ignored.txt"), "ONE\n");
    const patch = "*** Begin Patch\n*** Add File: nested/added.txt\n+new\n*** End Patch";
    expect(await client.send(2, "tool.check", { name: "patch", arguments: { patch } })).toMatchObject({ result: { allowed: true } });
    await expect(access(path.join(work, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await client.send(3, "tool.call", { name: "patch", arguments: { patch } })).toMatchObject({ result: { files: [{ kind: "add" }] } });
    expect(await client.send(4, "tool.call", { name: "edit", arguments: { path: "source.txt", edits: [{ oldText: "one", newText: "ONE" }, { oldText: "two", newText: "TWO" }] } })).toMatchObject({ result: { diff: expect.any(String) } });
    expect(await readFile(path.join(work, "source.txt"))).toEqual(Buffer.from("\uFEFFONE\r\nTWO\r\n"));
    const found = await client.send(5, "tool.call", { name: "find", arguments: { pattern: "*.txt" } });
    expect(found).toMatchObject({ result: { files: expect.arrayContaining([path.join(work, "source.txt"), path.join(work, "nested", "added.txt")]) } });
    expect(JSON.stringify(found.result)).not.toContain("ignored.txt");
    expect(await client.send(6, "tool.call", { name: "grep", arguments: { pattern: "ONE", literal: true, contextLines: 1 } })).toMatchObject({ result: { matches: [{ contextAfter: [{ text: "TWO\r" }] }] } });
    client.child.stdin.end();
    expect(await client.exited).toBe(0);
  });
  it("独立产物通过 JSON-RPC 执行文件工具，stdout 无额外日志", async () => {
    const { client, work } = await fixture();
    const content = "你好\n" + "\\\"\t\n".repeat(4096);
    expect(await client.send(2, "tool.call", { name: "write", arguments: { path: "note", content } })).toHaveProperty("result");
    expect(await readFile(path.join(work, "note"), "utf8")).toBe(content);
    expect(await client.send(3, "tool.call", { name: "read", arguments: { path: "note", maxLines: 1 } })).toMatchObject({ result: { text: "你好\n", truncated: true } });
    client.child.stdin.end(); expect(await client.exited).toBe(0); expect(client.stderr).toBe("");
  });
  it("坏 JSON 和超限请求各返回一次错误，下一条正常请求仍能处理", async () => {
    const { client } = await fixture();
    client.child.stdin.write("{broken\n");
    await client.response(null);
    client.child.stdin.write(Buffer.alloc(MAX_REQUEST_BYTES + 1, 120)); client.child.stdin.write("\n");
    expect(await client.send(2, "unknown")).toMatchObject({ error: { code: -32601 } });
    expect(client.messages.filter((m) => m.id === null).map((m) => m.error?.code)).toEqual([-32700, -32600]);
  });
  it.skipIf(process.platform !== "linux")("stdin EOF 中止活跃命令并清理后台后代", async () => {
    const { client, work } = await fixture();
    const pidFile = path.join(work, "child.pid");
    // EOF 会等宿主清理进程树再关闭输出。完整结果以管道关闭为界，不与普通 RPC 的 5 秒轮询竞争。
    client.request(2, "tool.call", { name: "run", arguments: { command: "sleep 30 & echo $! > child.pid; wait" }, approved: true });
    let pid = 0;
    await until(async () => {
      try {
        const text = await readFile(pidFile, "utf8");
        if (!/^\d+\n$/.test(text)) return false;
        pid = Number(text);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return false;
      }
    });
    expect(pid).toBeGreaterThan(1);
    client.child.stdin.end();
    expect(await client.exited).toBe(0);
    expect(client.messages.filter(m => m.id === 2)).toMatchObject([{ result: { reason: "cancelled", treeCleaned: true } }]);
    await until(async () => {
      try { return (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1]?.startsWith("Z") ?? false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    });
  });
  it.skipIf(process.platform !== "linux")("实际 bwrap 中运行独立宿主，命令写范围与秘密遮盖生效", async (context) => {
    if (!(await access("/usr/bin/bwrap").then(() => true, () => false))) return context.skip();
    const { root, file, config } = await paths();
    const protectedDir = path.join(root, "protected"), secret = path.join(root, "secret");
    await mkdir(config.outputDir); await mkdir(protectedDir);
    await writeFile(secret, "synthetic secret");
    const confined = { ...config, preset: "workspace_write" as const, denyRead: [secret], denyWrite: [protectedDir] };
    const plan = await buildSandboxLaunch(confined, { nodePath: process.execPath, entryPath: file, bwrapPath: "/usr/bin/bwrap" });
    const proof = await probeSandboxLaunch(plan);
    if (!proof.ok) { console.info(proof.reason); return context.skip(); }
    const child = await spawnSandboxLaunch(proof.launch);
    const client = new Client(file, root, child as ChildProcessWithoutNullStreams);
    expect(await client.send(1, "initialize", { protocolVersion: 1, config: { ...confined, sandboxed: true } })).toHaveProperty("result");
    // 使用夹具中的相对路径，验证系统挂载对 shell 生效。
    const command = `touch allowed && if touch ../protected/forbidden 2>/dev/null; then exit 11; fi; if cat ../secret >/dev/null 2>&1; then exit 12; fi; printf isolated`;
    expect(await client.send(2, "tool.call", { name: "run", arguments: { command } })).toMatchObject({ result: { exitCode: 0, output: "isolated", treeCleaned: true } });
    await expect(access(path.join(config.root, "allowed"))).resolves.toBeUndefined();
    await expect(access(path.join(protectedDir, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(secret, "utf8")).toBe("synthetic secret");
    client.child.stdin.end(); expect(await client.exited).toBe(0);
  });
});
