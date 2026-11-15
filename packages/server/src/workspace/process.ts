// SPDX-License-Identifier: GPL-3.0-or-later
// 测试和本地开发用的简单进程管理器（ProcessManager 的最小实现）。
// 生产环境用 4.5 的进程管理器（cgroup / Job 对象）。这里在结束时按 /proc 把整棵进程树找出来逐个结束：
// codex sandbox 会把命令放进新的会话（setsid），按进程组结束杀不到它（本机实测）。
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import type { ManagedChild, ProcessManager, SpawnSpec, TerminateReason } from "@opendots/contracts";

interface Entry {
  child: ManagedChild;
  pid: number;
}

/** Linux：读 /proc 得到 父进程号 → 子进程号 列表。 */
function childrenMap(): Map<number, number[]> {
  const map = new Map<number, number[]>();
  let names: string[] = [];
  try {
    names = readdirSync("/proc");
  } catch {
    return map;
  }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const stat = readFileSync(`/proc/${n}/stat`, "utf8");
      // 第 2 个字段（进程名）可能带空格和括号，从最后一个 ')' 往后数
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ppid = Number(rest[1]);
      const list = map.get(ppid) ?? [];
      list.push(Number(n));
      map.set(ppid, list);
    } catch {
      // 进程已经退出
    }
  }
  return map;
}

function descendants(pid: number): number[] {
  const map = childrenMap();
  const out: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    const p = queue.shift() as number;
    for (const c of map.get(p) ?? []) {
      out.push(c);
      queue.push(c);
    }
  }
  return out;
}

function signalAll(pids: readonly number[], sig: NodeJS.Signals): void {
  for (const p of pids) {
    try {
      process.kill(p, sig);
    } catch {
      // 已经退出
    }
  }
}

/** 先冻住整棵树再结束，避免结束过程中又生出新的子进程。 */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // 忽略
    }
    return;
  }
  const seen = new Set<number>([pid]);
  for (let round = 0; round < 5; round++) {
    const found = descendants(pid).filter((p) => !seen.has(p));
    if (round > 0 && found.length === 0) break;
    for (const p of found) seen.add(p);
    signalAll([...seen], "SIGSTOP");
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // 不是进程组长或已经退出
  }
  signalAll([...seen], "SIGKILL");
}

export interface LocalProcessManager extends ProcessManager {
  /** 还没结束的进程数。 */
  aliveCount(): number;
  /** 最近一次 terminate 的原因（测试用）。 */
  readonly terminations: { processId: string; reason: TerminateReason }[];
}

export function localProcessManager(): LocalProcessManager {
  const live = new Map<string, Entry>();
  const terminations: { processId: string; reason: TerminateReason }[] = [];
  let seq = 0;
  return {
    terminations,
    aliveCount: () => live.size,
    async spawn(spec: SpawnSpec): Promise<ManagedChild> {
      const proc = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        proc.once("spawn", () => resolve());
        proc.once("error", reject);
      });
      const processId = `prc:local:${process.pid}:${++seq}`;
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        proc.once("close", (code, signal) => {
          live.delete(processId);
          resolve({ code, signal });
        });
      });
      proc.stdin.on("error", () => undefined);
      const child: ManagedChild = {
        processId,
        pid: proc.pid as number,
        write: (d) => {
          proc.stdin.write(d);
        },
        closeStdin: () => {
          proc.stdin.end();
        },
        onStdout: (l) => {
          proc.stdout.setEncoding("utf8");
          proc.stdout.on("data", l);
        },
        onStderr: (l) => {
          proc.stderr.setEncoding("utf8");
          proc.stderr.on("data", l);
        },
        exited,
      };
      live.set(processId, { child, pid: proc.pid as number });
      return child;
    },
    async terminate(processId: string, reason: TerminateReason): Promise<void> {
      terminations.push({ processId, reason });
      const e = live.get(processId);
      if (!e) return;
      killTree(e.pid);
      await e.child.exited;
    },
  };
}
