// SPDX-License-Identifier: GPL-3.0-or-later
// 对正式包内的 Node 和工具宿主做无模型冒烟；不借用源码、node_modules 或真实 HOME。
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

export async function smokeBuiltinToolHost(install: string, work: string): Promise<void> {
  const root = join(work, "work"), tmp = join(work, "tmp");
  await mkdir(root, { recursive: true });
  await mkdir(tmp, { recursive: true });
  const windows = process.platform === "win32";
  const node = windows ? join(install, "node", "node.exe") : join(install, "node", "bin", "node");
  const env = { PATH: process.env.PATH ?? "", HOME: work, USERPROFILE: work, TMPDIR: tmp, TEMP: tmp, TMP: tmp, ...(windows ? { PATHEXT: ".COM;.EXE;.BAT;.CMD" } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const child = spawn(node, [join(install, "app", "builtin-toolhost.mjs")], { cwd: root, env, stdio: "pipe" });
  let stderr = "";
  child.stderr.on("data", (b: Buffer) => { stderr = (stderr + b.toString()).slice(-8192); });
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    try {
      const message = JSON.parse(line) as { id: number; result?: Record<string, unknown>; error?: unknown };
      const p = pending.get(message.id);
      if (!p) return;
      pending.delete(message.id);
      if (message.error) p.reject(new Error(JSON.stringify(message.error)));
      else p.resolve(message.result ?? {});
    } catch (error) {
      for (const p of pending.values()) p.reject(error as Error);
      pending.clear();
    }
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      for (const p of pending.values()) p.reject(new Error("工具宿主提前退出：" + stderr));
      pending.clear();
      resolve(code);
    });
  });
  // 立即挂拒绝处理器，启动失败也不产生未处理拒绝。
  void exited.catch(() => {});
  let id = 0;
  const request = (method: string, params: unknown) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const requestId = ++id;
    pending.set(requestId, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
  });
  const timeout = setTimeout(() => {
    for (const p of pending.values()) p.reject(new Error("工具宿主包冒烟超时：" + stderr));
    pending.clear();
    child.kill();
  }, 20_000);
  try {
    await request("initialize", { protocolVersion: 1, config: { root, tmpDir: tmp, outputDir: join(tmp, "output"), preset: "workspace_write", sandboxed: false, network: false, denyRead: [], denyWrite: [], env, commandTimeoutMs: 5000, maxOutputBytes: 1024 * 1024, ...(windows ? { odjobPath: join(install, "odjob.exe") } : {}) } });
    await request("tool.call", { name: "write", arguments: { path: "package-smoke.txt", content: "packaged builtin host" } });
    if (await readFile(join(root, "package-smoke.txt"), "utf8") !== "packaged builtin host") throw new Error("包内宿主文件写入不正确");
    const run = await request("tool.call", { name: "run", approved: true, arguments: { command: windows ? "Write-Output packaged-command" : "printf packaged-command" } });
    if (run.exitCode !== 0 || !String(run.output).includes("packaged-command") || run.treeCleaned !== true) throw new Error("包内宿主命令/后代清理失败：" + JSON.stringify(run));
    const quote = (value: string): string => windows ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
    const native = await request("tool.call", { name: "run", approved: true, arguments: { command: `${windows ? "& " : ""}${quote(node)} --version` } });
    if (native.exitCode !== 0 || !/^v\d+\.\d+\.\d+\s*$/.test(String(native.output)) || native.treeCleaned !== true) throw new Error("包内 Node 原生命令执行失败：" + JSON.stringify(native));
    await request("shutdown", {});
    child.stdin.end();
    if (await exited !== 0) throw new Error("包内宿主退出失败：" + stderr);
    console.log("    ok  包内 Node + builtin-toolhost 文件/命令/退出冒烟（Windows 使用包内 odjob）");
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited.catch(() => {});
    lines.close();
  }
}
