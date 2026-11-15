// SPDX-License-Identifier: GPL-3.0-or-later
// POSIX 上的进程表：Linux 读 /proc，macOS 调 ps。用于进程组的后备方案和 macOS（4.5），以及按启动时间核对（5.8）。
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";

export interface ProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  /** 进程状态的第一个字母；Z 是僵尸进程（已经结束、等父进程回收）。 */
  state: string;
}

export interface ProcTable {
  list(): Promise<ProcInfo[]>;
  /** 操作系统记录的启动时间，进程不在时为 null。同一个进程每次读到的值完全一样。 */
  startTime(pid: number): Promise<string | null>;
  /** 进程的参数列表，进程不在时为 null。 */
  argv(pid: number): Promise<string[] | null>;
}

/** 解析 /proc/<pid>/stat（进程名可能带空格和括号，按最后一个右括号切）。 */
export function parseProcStat(text: string): { pid: number; state: string; ppid: number; pgid: number; startTicks: number } | null {
  const close = text.lastIndexOf(")");
  const open = text.indexOf("(");
  if (close < 0 || open < 0) return null;
  const pid = Number(text.slice(0, open).trim());
  const rest = text.slice(close + 2).split(" ");
  // rest[0] 是第 3 个字段 state；starttime 是第 22 个字段。
  const state = rest[0] ?? "";
  const ppid = Number(rest[1]);
  const pgid = Number(rest[2]);
  const startTicks = Number(rest[19]);
  if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid)) return null;
  return { pid, state, ppid, pgid, startTicks };
}

/** Linux 的 CLK_TCK 几乎总是 100。 */
const CLK_TCK = 100;

export function linuxProcTable(procRoot = "/proc"): ProcTable {
  let btime: number | null = null;
  const bootTime = async () => {
    if (btime !== null) return btime;
    const stat = await readFile(`${procRoot}/stat`, "utf8");
    const m = /^btime (\d+)$/m.exec(stat);
    btime = m ? Number(m[1]) : 0;
    return btime;
  };
  const readStat = async (pid: number) => {
    try {
      return parseProcStat(await readFile(`${procRoot}/${pid}/stat`, "utf8"));
    } catch {
      return null;
    }
  };
  return {
    async list() {
      const out: ProcInfo[] = [];
      for (const name of await readdir(procRoot)) {
        if (!/^\d+$/.test(name)) continue;
        const s = await readStat(Number(name));
        if (s) out.push({ pid: s.pid, ppid: s.ppid, pgid: s.pgid, state: s.state });
      }
      return out;
    },
    async startTime(pid) {
      const s = await readStat(pid);
      if (!s || !Number.isFinite(s.startTicks)) return null;
      const bt = await bootTime();
      return new Date(Math.round((bt + s.startTicks / CLK_TCK) * 1000)).toISOString();
    },
    async argv(pid) {
      try {
        const raw = await readFile(`${procRoot}/${pid}/cmdline`, "utf8");
        if (!raw) return null;
        const parts = raw.split("\0");
        if (parts[parts.length - 1] === "") parts.pop();
        return parts;
      } catch {
        return null;
      }
    },
  };
}

function runPs(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/bin/ps", args, { env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" }, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      // 进程不在时 ps 返回 1、输出为空。
      if (err && !stdout) {
        if ((err as { code?: unknown }).code === 1) return resolve("");
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

export function parsePsTable(text: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4) continue;
    const [pid, ppid, pgid, state] = [Number(f[0]), Number(f[1]), Number(f[2]), f[3]!];
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid)) continue;
    out.push({ pid, ppid, pgid, state: state.slice(0, 1) });
  }
  return out;
}

export function darwinProcTable(): ProcTable {
  return {
    async list() {
      return parsePsTable(await runPs(["-axo", "pid=,ppid=,pgid=,stat="]));
    },
    async startTime(pid) {
      const t = (await runPs(["-o", "lstart=", "-p", String(pid)])).trim();
      return t || null;
    },
    async argv(pid) {
      // macOS 的 ps 只给空格拼起来的命令行，核对时按同样的拼法比较。
      const t = (await runPs(["-ww", "-o", "command=", "-p", String(pid)])).replace(/\n$/, "");
      return t ? [t] : null;
    },
  };
}

/**
 * 从根进程和进程组出发，按父进程号找出整棵树（包括另开会话、换了进程组的后代）。
 * 僵尸进程不算活着，但它的子进程照样算。
 */
export function collectTree(procs: readonly ProcInfo[], roots: Iterable<number>, pgid: number | null): Set<number> {
  const found = new Set<number>(roots);
  if (pgid !== null) for (const p of procs) if (p.pgid === pgid) found.add(p.pid);
  const children = new Map<number, number[]>();
  for (const p of procs) {
    const list = children.get(p.ppid);
    if (list) list.push(p.pid);
    else children.set(p.ppid, [p.pid]);
  }
  const stack = [...found];
  while (stack.length) {
    const pid = stack.pop()!;
    for (const c of children.get(pid) ?? []) {
      if (!found.has(c)) {
        found.add(c);
        stack.push(c);
      }
    }
  }
  return found;
}

/** 在 found 里、还活着（不是僵尸）的进程。 */
export function aliveIn(procs: readonly ProcInfo[], set: ReadonlySet<number>): number[] {
  return procs.filter((p) => set.has(p.pid) && p.state !== "Z" && p.state !== "X").map((p) => p.pid);
}
