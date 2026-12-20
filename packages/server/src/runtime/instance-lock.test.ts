// SPDX-License-Identifier: GPL-3.0-or-later
// 单实例保护：同一个数据目录只能有一个实例；锁是操作系统的文件锁，持有者死了自动释放。
// 跨进程的几条起真的 node 子进程（不调用任何模型）。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { INSTANCE_INFO_FILE, InstanceLockedError, acquireInstanceLock, readInstanceHolder } from "./instance-lock.ts";

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "opendots-lock-"));
  dirs.push(d);
  return d;
}

const LOCK_MODULE = pathToFileURL(join(import.meta.dirname, "instance-lock.ts")).href;

/** 子进程脚本：hold 模式拿到锁后打印 locked 并一直拿着；try 模式试一次，被占用时以 3 退出并打印原因。 */
function childScript(dir: string): string {
  const file = join(dir, "lock-child.mjs");
  writeFileSync(
    file,
    `import { acquireInstanceLock, InstanceLockedError } from ${JSON.stringify(LOCK_MODULE)};
const [mode, dataDir] = process.argv.slice(2);
try {
  // The running service retains its InstanceLock until shutdown. The test
  // process must also keep the SQLite connection reachable while it waits.
  globalThis.instanceLock = acquireInstanceLock(dataDir);
} catch (e) {
  if (e instanceof InstanceLockedError) { console.log("busy " + (e.holder?.pid ?? "?") + " " + e.message); process.exit(3); }
  throw e;
}
if (mode === "hold") {
  globalThis.gc();
  await new Promise(resolve => setImmediate(resolve));
}
console.log("locked");
if (mode === "hold") setInterval(() => {}, 1000);
`,
  );
  return file;
}

function run(script: string, mode: "hold" | "try", dataDir: string): { child: ChildProcess; out: Promise<string>; exit: Promise<number | null> } {
  const child = spawn(process.execPath, ["--expose-gc", script, mode, dataDir], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let buf = "";
  let err = "";
  const out = new Promise<string>((resolve) => {
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      if (buf.includes("\n")) resolve(buf);
    });
    child.once("exit", () => resolve(buf + err));
  });
  child.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  const exit = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, out, exit };
}

describe("实例锁", () => {
  it("同一进程里第二次拿锁被拒绝，报出持有者；释放后可以再拿", () => {
    const dir = tempDir();
    const a = acquireInstanceLock(dir, { now: () => "2026-11-16T00:00:00.000Z" });
    expect(readInstanceHolder(dir)).toEqual({ pid: process.pid, startedAt: "2026-11-16T00:00:00.000Z" });
    let err: unknown = null;
    try {
      acquireInstanceLock(dir);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InstanceLockedError);
    expect((err as InstanceLockedError).holder).toEqual({ pid: process.pid, startedAt: "2026-11-16T00:00:00.000Z" });
    expect((err as Error).message).toContain(`进程 ${process.pid}`);
    // 被拒绝的那次不能动 instance.json。
    expect(readInstanceHolder(dir)?.startedAt).toBe("2026-11-16T00:00:00.000Z");
    a.release();
    a.release();
    expect(existsSync(join(dir, INSTANCE_INFO_FILE))).toBe(false);
    const b = acquireInstanceLock(dir);
    b.release();
  });

  it("instance.json 读不到时照样拒绝，只是不说是谁", () => {
    const dir = tempDir();
    const a = acquireInstanceLock(dir);
    rmSync(join(dir, INSTANCE_INFO_FILE));
    expect(() => acquireInstanceLock(dir)).toThrow(/另一个进程/);
    a.release();
  });

  it("释放时不删别人写的 instance.json", () => {
    const dir = tempDir();
    const a = acquireInstanceLock(dir);
    writeFileSync(join(dir, INSTANCE_INFO_FILE), JSON.stringify({ pid: 1, startedAt: "x" }));
    a.release();
    expect(JSON.parse(readFileSync(join(dir, INSTANCE_INFO_FILE), "utf8"))).toEqual({ pid: 1, startedAt: "x" });
  });

  it.runIf(process.platform !== "win32")("另一个进程拿着锁时被拒绝；那个进程被杀掉后锁自动释放", async () => {
    const dir = tempDir();
    const script = childScript(tempDir());
    const holder = run(script, "hold", dir);
    expect(await holder.out).toBe("locked\n");
    let err: unknown = null;
    try {
      acquireInstanceLock(dir);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InstanceLockedError);
    expect((err as InstanceLockedError).holder?.pid).toBe(holder.child.pid);
    // 不走正常退出：进程直接死掉，锁跟着没了（没有过期锁的问题）。
    holder.child.kill("SIGKILL");
    await holder.exit;
    const lock = acquireInstanceLock(dir);
    expect(readInstanceHolder(dir)?.pid).toBe(process.pid);
    lock.release();
  });

  it.runIf(process.platform !== "win32")("本进程拿着锁时，另一个进程拿不到", async () => {
    const dir = tempDir();
    const script = childScript(tempDir());
    const lock = acquireInstanceLock(dir);
    const other = run(script, "try", dir);
    expect(await other.exit).toBe(3);
    expect(await other.out).toContain(`busy ${process.pid}`);
    lock.release();
    const again = run(script, "try", dir);
    expect(await again.exit).toBe(0);
  });
});
