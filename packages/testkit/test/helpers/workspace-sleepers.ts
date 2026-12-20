// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename } from "node:path";

/** 场景 15 的 Linux 进程检查。僵尸进程不再运行。 */
export function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** 只核对本场景工作区的检查或初始化命令。其他测试进程的参数可能恰好含有相同数字。 */
export function workspaceSleepers(path: string, seconds: string): number[] {
  const cwd = realpathSync(path);
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const base = "/proc/" + name;
    try {
      const args = readFileSync(base + "/cmdline", "utf8").split("\0");
      // 包装器和 sh -c 带着完整脚本，sleep 子进程只有时长。
      if (!(basename(args[0] ?? "") === "sleep" && args[1] === seconds) &&
          !args.some(a => a.includes("sleep " + seconds + ";"))) continue;
      if (!args.includes(path) && !args.includes(cwd) && readlinkSync(base + "/cwd") !== cwd) continue;
      if (alive(Number(name))) out.push(Number(name));
    } catch (error) {
      // 无关用户的 /proc 项或刚退出的进程。已记录的 PID 在重启后另行逐个核对。
      if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return out;
}
