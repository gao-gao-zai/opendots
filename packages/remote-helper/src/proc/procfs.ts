// SPDX-License-Identifier: GPL-3.0-or-later
// 读 /proc（m7-spec 4.1、4.4）：进程表、启动时间（时钟滴答，防 pid 复用）、命令行的哈希、环境变量标记扫描。
// 启动时间用 /proc/<pid>/stat 的第 22 个字段原样比，不折算成墙上时间：/proc/stat 的 btime 在不同进程里读可能差一秒。
// /proc 的文件都很小，同步读：杀进程树时每一轮要读几百个文件，走线程池在机器很忙时慢得多。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { parseProcStat } from "@opendots/server/process/proctable";

export interface ProcEntry {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  /** 开机以来的时钟滴答。 */
  startTicks: number;
}

export interface ProcFs {
  readonly root: string;
  stat(pid: number): Promise<ProcEntry | null>;
  list(): Promise<ProcEntry[]>;
  /** /proc/<pid>/cmdline 原样的字节。进程不在、是内核线程时为 null。 */
  cmdline(pid: number): Promise<Buffer | null>;
  /** 带着这些标记（`名字=值`）之一的进程：标记 → pid 列表。读不了 environ 的（别的用户的）跳过。 */
  scanMarkers(markers: readonly string[]): Promise<Map<string, number[]>>;
}

export function isAliveState(state: string): boolean {
  return state !== "Z" && state !== "X" && state !== "";
}

/** argv 在 /proc/<pid>/cmdline 里的样子：每个参数后面跟一个 NUL。 */
export function cmdlineHash(argv: readonly string[]): string {
  return hashCmdline(Buffer.from(argv.map((a) => `${a}\0`).join(""), "utf8"));
}

export function hashCmdline(raw: Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** cmdline 的原始字节 → 参数列表。 */
export function splitCmdline(raw: Buffer): string[] {
  const parts = raw.toString("utf8").split("\0");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function hasMarker(environ: Buffer, needle: Buffer): boolean {
  let from = 0;
  for (;;) {
    const i = environ.indexOf(needle, from);
    if (i < 0) return false;
    const startOk = i === 0 || environ[i - 1] === 0;
    const endOk = i + needle.length === environ.length || environ[i + needle.length] === 0;
    if (startOk && endOk) return true;
    from = i + 1;
  }
}

export function createProcFs(root = "/proc"): ProcFs {
  const stat = async (pid: number): Promise<ProcEntry | null> => {
    try {
      const s = parseProcStat(readFileSync(`${root}/${pid}/stat`, "utf8"));
      if (s === null || !Number.isFinite(s.startTicks)) return null;
      return { pid: s.pid, ppid: s.ppid, pgid: s.pgid, state: s.state, startTicks: s.startTicks };
    } catch {
      return null;
    }
  };
  const pids = (): number[] => readdirSync(root).filter((n) => /^\d+$/.test(n)).map(Number);
  return {
    root,
    stat,
    async list() {
      const out: ProcEntry[] = [];
      for (const pid of pids()) {
        const s = await stat(pid);
        if (s !== null) out.push(s);
      }
      return out;
    },
    async cmdline(pid) {
      try {
        const raw = readFileSync(`${root}/${pid}/cmdline`);
        return raw.length === 0 ? null : raw;
      } catch {
        return null;
      }
    },
    async scanMarkers(markers) {
      const out = new Map<string, number[]>();
      if (markers.length === 0) return out;
      const needles = markers.map((m) => [m, Buffer.from(m, "utf8")] as const);
      for (const pid of pids()) {
        let env: Buffer;
        try {
          env = readFileSync(`${root}/${pid}/environ`);
        } catch {
          continue;
        }
        for (const [m, needle] of needles) {
          if (!hasMarker(env, needle)) continue;
          const list = out.get(m);
          if (list) list.push(pid);
          else out.set(m, [pid]);
        }
      }
      return out;
    },
  };
}
