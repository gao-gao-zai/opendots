// SPDX-License-Identifier: GPL-3.0-or-later
// 包冒烟（m6-spec 11.2）用的 /proc 小工具：进程树、命令行、打开的文件、环境变量；安装目录的快照。只在 Linux 上有意义。
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { processChildren } from "../../src/index.ts";

/** pid 下面所有的子孙进程（按 /proc 的 children 一层层找；读不到的跳过）。 */
export function descendants(pid: number): number[] {
  const out: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    const p = queue.shift()!;
    for (const c of processChildren(p)) {
      if (out.includes(c)) continue;
      out.push(c);
      queue.push(c);
    }
  }
  return out;
}

/** 命令行（参数之间的 \0 换成空格）；进程不在了为空串。 */
export function cmdline(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
  } catch {
    return "";
  }
}

/** 环境变量；读不到为空。 */
export function environ(pid: number): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const kv of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
      const i = kv.indexOf("=");
      if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
    }
  } catch {
    // 进程不在了
  }
  return out;
}

export interface OpenFile {
  fd: string;
  target: string;
  /** fdinfo 的 flags（八进制解出来的数）；读不到为 null。 */
  flags: number | null;
}

/** 打开的文件（/proc/<pid>/fd 的链接和 fdinfo 的 flags）。 */
export function openFiles(pid: number): OpenFile[] {
  const out: OpenFile[] = [];
  let fds: string[];
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return out;
  }
  for (const fd of fds) {
    let target: string;
    try {
      target = readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    let flags: number | null = null;
    try {
      const m = /^flags:\s*([0-7]+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8"));
      if (m) flags = parseInt(m[1]!, 8);
    } catch {
      // 刚关掉
    }
    out.push({ fd, target, flags });
  }
  return out;
}

const O_ACCMODE = 0o3;

export function inside(dir: string, p: string): boolean {
  const r = relative(dir, p);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/**
 * 以写方式打开、又不在 allowed 里面的普通路径（/dev、/proc 下的不算）。服务和它的子进程只该往临时根目录里写（第 11.2 节第 9 条）。
 * 只看采样那一刻打开着的，是尽力而为的检查。
 */
export function writesOutside(files: readonly OpenFile[], allowed: readonly string[]): OpenFile[] {
  return files.filter((f) => {
    if (!f.target.startsWith("/")) return false;
    const path = f.target.replace(/ \(deleted\)$/, "");
    if (path.startsWith("/dev/") || path.startsWith("/proc/")) return false;
    if (f.flags === null || (f.flags & O_ACCMODE) === 0) return false;
    return !allowed.some((a) => inside(a, path));
  });
}

/** 目录树的快照：相对路径 → 大小、修改时间（毫秒）、类型。比两次快照看安装目录有没有被写过。 */
export function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      out.set(relative(root, p), `${st.isDirectory() ? "d" : st.isSymbolicLink() ? "l" : "f"}:${st.isDirectory() ? 0 : st.size}:${st.mtimeMs}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out;
}

/** 两次快照的差别（新增、删掉、变了的），最多列 limit 条。 */
export function diffSnapshots(a: Map<string, string>, b: Map<string, string>, limit = 20): string[] {
  const out: string[] = [];
  for (const [k, v] of b) if (!a.has(k)) out.push(`新增 ${k}`);
  else if (a.get(k) !== v) out.push(`变了 ${k}（${a.get(k)} → ${v}）`);
  for (const k of a.keys()) if (!b.has(k)) out.push(`删掉 ${k}`);
  return out.slice(0, limit);
}

/** 目录下所有的普通文件（递归）。 */
export function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}
