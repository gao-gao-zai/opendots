// SPDX-License-Identifier: GPL-3.0-or-later
// cgroup v2 的几个基本操作：读进程列表、写 cgroup.kill、等到 cgroup.events 里 populated 为 0（4.5、5.8）。
import { watch } from "node:fs";
import { readFile, readdir, rmdir, writeFile, access } from "node:fs/promises";
import * as path from "node:path";
import { isErrno } from "./backend.ts";

export const CGROUP_ROOT = "/sys/fs/cgroup";

/** 从 /proc/<pid>/cgroup 的内容里取 cgroup v2 的路径（`0::/a/b`）。 */
export function parseProcCgroup(text: string): string | null {
  for (const line of text.split("\n")) {
    if (line.startsWith("0::")) return line.slice(3).trim();
  }
  return null;
}

export function cgroupDir(rel: string, root = CGROUP_ROOT): string {
  return path.posix.join(root, rel);
}

/** cgroup 里（不含子 cgroup）的进程号；目录不在时为空。 */
export async function cgroupProcs(dir: string): Promise<number[]> {
  try {
    const text = await readFile(path.posix.join(dir, "cgroup.procs"), "utf8");
    return text
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map(Number);
  } catch (e) {
    if (isErrno(e, "ENOENT", "ENODEV")) return [];
    throw e;
  }
}

/** 这个 cgroup 和它的子 cgroup 里还有没有进程；目录不在时为 false。 */
export async function cgroupPopulated(dir: string): Promise<boolean> {
  try {
    const text = await readFile(path.posix.join(dir, "cgroup.events"), "utf8");
    const m = /^populated (\d)$/m.exec(text);
    if (m) return m[1] === "1";
    return (await cgroupProcs(dir)).length > 0;
  } catch (e) {
    if (isErrno(e, "ENOENT", "ENODEV")) return false;
    throw e;
  }
}

export async function cgroupSubdirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => path.posix.join(dir, e.name));
  } catch (e) {
    if (isErrno(e, "ENOENT", "ENODEV")) return [];
    throw e;
  }
}

/** 结束 cgroup 里（含子 cgroup）的所有进程。没有 cgroup.kill（5.14 之前的内核）时先冻结，再逐个 SIGKILL。 */
export async function cgroupKill(dir: string): Promise<void> {
  const killFile = path.posix.join(dir, "cgroup.kill");
  if (await exists(killFile)) {
    try {
      await writeFile(killFile, "1");
      return;
    } catch (e) {
      if (!(await exists(dir))) return;
      throw e;
    }
  }
  if (!(await exists(dir))) return;
  await writeFile(path.posix.join(dir, "cgroup.freeze"), "1").catch(() => {});
  const killAll = async (d: string) => {
    for (const pid of await cgroupProcs(d)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 已经结束。
      }
    }
    for (const sub of await cgroupSubdirs(d)) await killAll(sub);
  };
  await killAll(dir);
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** 等文件变化（inotify），最多等 ms 毫秒；cgroup.events 的变化会产生修改事件。 */
function waitChange(file: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let w: ReturnType<typeof watch> | null = null;
    const done = () => {
      clearTimeout(t);
      w?.close();
      resolve();
    };
    const t = setTimeout(done, ms);
    t.unref?.();
    try {
      w = watch(file, { persistent: false }, done);
      w.on("error", done);
    } catch {
      // 不能监听就只靠定时器。
    }
  });
}

export interface WaitEmptyOptions {
  /** 每隔多久再写一次 cgroup.kill；不给就只等不杀。 */
  rekillMs?: number;
  /** 等太久时打一条日志。 */
  onSlow?: (elapsedMs: number) => void;
}

/** 等到 cgroup 里没有进程（populated 0 或目录已经不在）。 */
export async function cgroupWaitEmpty(dir: string, opts: WaitEmptyOptions = {}): Promise<void> {
  const started = Date.now();
  let lastKill = started;
  let interval = 10;
  let warned = false;
  const events = path.posix.join(dir, "cgroup.events");
  while (await cgroupPopulated(dir)) {
    await waitChange(events, interval);
    interval = Math.min(interval * 2, 250);
    const now = Date.now();
    if (opts.rekillMs !== undefined && now - lastKill >= opts.rekillMs) {
      lastKill = now;
      await cgroupKill(dir).catch(() => {});
    }
    if (!warned && now - started > 10_000) {
      warned = true;
      opts.onSlow?.(now - started);
    }
  }
}

/** 删掉 cgroup 目录（先删子目录）。还有进程时会失败，忽略。 */
export async function cgroupRemove(dir: string): Promise<void> {
  for (const sub of await cgroupSubdirs(dir)) await cgroupRemove(sub);
  try {
    await rmdir(dir);
  } catch (e) {
    if (!isErrno(e, "ENOENT", "ENODEV", "EBUSY")) throw e;
  }
}

/** 结束并等到确认没有进程，然后（可选）删目录。 */
export async function cgroupTerminate(dir: string, opts: { remove: boolean; onSlow?: (ms: number) => void }): Promise<void> {
  if (await cgroupPopulated(dir)) {
    await cgroupKill(dir);
    await cgroupWaitEmpty(dir, { rekillMs: 1000, ...(opts.onSlow ? { onSlow: opts.onSlow } : {}) });
  }
  if (opts.remove) await cgroupRemove(dir).catch(() => {});
}
