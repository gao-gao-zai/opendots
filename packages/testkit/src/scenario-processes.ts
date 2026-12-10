// SPDX-License-Identifier: GPL-3.0-or-later
// 场景起的子进程：登记和收尾（m5 G 块）。
// 场景里的子进程都经平台真的进程管理器起（假智能体的"睡觉的 node"、检查命令、Codex 大脑的假 app-server……），
// 起在 systemd 的 scope 或自建的 cgroup 里，不在测试进程的进程树下。正常关闭时平台自己结束它们；
// 但模拟崩溃（`stop({crash: true})`、`restart({crash: true})`）故意不结束子进程，留给下一次启动的残留清理，
// 之后没有接着启动、或者接着启动的那个没收干净时，以前就没人管了。
// 这里记下每个场景的平台登记的进程（编号、pid、启动时间、容器），场景 close 时把"主人已经停了"的场景的、还活着的进程结束掉，
// 等它们真的没了才返回。核对 pid 时比对操作系统记的启动时间，pid 被别的进程复用了不会误杀。
// Linux 按 /proc 核对身份；Windows 清理走生产进程管理器的 Job 和创建时间核对，绝不按裸 pid 结束。
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import type { ManagedProcess } from "@opendots/contracts";
import type { OpenDots } from "@opendots/server";

/** 场景记下的一个进程。 */
export interface ScenarioProcess {
  processId: string;
  pid: number;
  /** 进程管理器登记的启动时间。 */
  startedAtOs: string;
  /** cgroup 路径、进程组号或 Job 对象名（D-138）。 */
  container: string;
}

interface Entry extends ScenarioProcess {
  owner: object;
  /** 登记时从 /proc 读到的启动时刻（时钟滴答）；读不到时为 null。 */
  ticks: number | null;
  /** 主人（那个场景）停了没有。 */
  stopped: () => boolean;
  /** Windows 复用生产 Job 清理：结束仍受管的实例，再按原记录核对残留容器。 */
  cleanupWindows: () => Promise<void>;
}

const registry = new Map<string, Entry>();
let exitHooked = false;

const PROC = "/proc";
const CGROUP_ROOT = "/sys/fs/cgroup/";
/** Linux 的 CLK_TCK 几乎总是 100（和进程管理器的 proctable 一样）。 */
const CLK_TCK = 100;
let bootTime: number | null = null;

function hasProc(): boolean {
  return process.platform === "linux" && existsSync(`${PROC}/self/stat`);
}

/** /proc/<pid>/stat 的状态和启动时刻；进程不在时为 null。 */
function readStat(pid: number): { state: string; ticks: number } | null {
  let text: string;
  try {
    text = readFileSync(`${PROC}/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  // 进程名可能带空格和括号，按最后一个右括号切；starttime 是第 22 个字段。
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const rest = text.slice(close + 2).split(" ");
  const ticks = Number(rest[19]);
  return { state: rest[0] ?? "", ticks: Number.isFinite(ticks) ? ticks : -1 };
}

/** 进程现在的启动时刻（/proc 的时钟滴答），按它认进程；不在或不是 Linux 时为 null。 */
export function processStartTicks(pid: number): number | null {
  if (!hasProc()) return null;
  return readStat(pid)?.ticks ?? null;
}

/** 和进程管理器的 linuxProcTable().startTime 同一个算法（开机时间 + 滴答）。 */
function startIso(ticks: number): string {
  if (bootTime === null) {
    const m = /^btime (\d+)$/m.exec(readFileSync(`${PROC}/stat`, "utf8"));
    bootTime = m ? Number(m[1]) : 0;
  }
  return new Date(Math.round((bootTime + ticks / CLK_TCK) * 1000)).toISOString();
}

/** 这个进程（按记下的 pid 和启动时间认）还活着吗。僵尸进程（已经结束、等回收）算没了。 */
export function scenarioProcessAlive(p: ScenarioProcess & { ticks?: number | null }): boolean {
  if (!hasProc()) {
    try {
      process.kill(p.pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  const st = readStat(p.pid);
  if (!st || st.state === "Z" || st.state === "X") return false;
  // 登记时读到了启动时刻：按它比；没读到（继承来的记录）按进程管理器记的启动时间比。
  if (p.ticks !== undefined && p.ticks !== null) return st.ticks === p.ticks;
  return startIso(st.ticks) === p.startedAtOs;
}

/** 按 PID 和创建时间查询原来的进程是否仍在；Windows 一次查询整批，不把复用 PID 的进程算作残留。 */
export async function scenarioProcessesAlive(records: readonly ScenarioProcess[]): Promise<boolean[]> {
  if (process.platform !== "win32") return records.map((p) => scenarioProcessAlive(p));
  if (records.length === 0) return [];
  for (const p of records) {
    if (!Number.isSafeInteger(p.pid) || p.pid <= 0 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(p.startedAtOs)) {
      throw new Error(`无效的 Windows 进程身份：${p.pid} ${p.startedAtOs}`);
    }
  }
  // 持有查询句柄期间进程对象不会被回收，创建时间不会与另一个复用 PID 的进程混淆。
  const script = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class ScenarioProcessTimes {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr handle, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static string CreatedAt(int pid) {
    IntPtr handle = OpenProcess(0x101000, false, pid); // QUERY_LIMITED_INFORMATION | SYNCHRONIZE
    if (handle == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      if (error == 87) return null;
      throw new Win32Exception(error);
    }
    try {
      long creation, exit, kernel, user;
      if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) throw new Win32Exception(Marshal.GetLastWin32Error());
      uint state = WaitForSingleObject(handle, 0);
      if (state == 0) return null;
      if (state != 258) throw new Win32Exception(Marshal.GetLastWin32Error());
      return DateTime.FromFileTimeUtc(creation).ToString("o");
    } finally { CloseHandle(handle); }
  }
}
'@
@(${[...new Set(records.map((p) => p.pid))].join(",")}) | ForEach-Object {
  $created = [ScenarioProcessTimes]::CreatedAt($_)
  if ($null -ne $created) { Write-Output "$_ $created" }
}`;
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true });
  const created = new Map<number, string>();
  for (const line of stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const match = /^(\d+) (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z)$/.exec(line);
    if (!match) throw new Error(`Windows 进程身份查询返回了无效结果：${line}`);
    created.set(Number(match[1]), match[2]!);
  }
  return records.map((p) => created.get(p.pid) === p.startedAtOs);
}

function kill(e: Entry): void {
  // Windows 的 PID 存活探测不能区分复用。close 走 cleanupWindows；exit 钩子不能异步等 Job 清理，
  // 假子进程的父进程监视负责测试进程意外退出后的兜底，不能在这里按旧 PID 误杀别的 worker。
  if (process.platform === "win32") return;
  // cgroup 容器：整个容器一起结束（检查命令可能有子孙进程）。路径里带进程编号，不会碰到别人的。
  if (e.container.startsWith("cgroup:")) {
    const dir = e.container.slice("cgroup:".length);
    if (dir.startsWith(CGROUP_ROOT) && !dir.includes("/../")) {
      try {
        writeFileSync(`${dir}/cgroup.kill`, "1");
      } catch {
        // 没有 cgroup.kill（老内核）或容器已经收掉了：下面按 pid 结束
      }
    }
  }
  if (!scenarioProcessAlive(e)) return;
  try {
    process.kill(e.pid, "SIGKILL");
  } catch {
    // 已经没了
  }
}

function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  // 测试进程正常退出时还有没收的（场景没 close、close 卡住）：同步结束掉。被 SIGKILL 时这里跑不到，
  // 假智能体的子进程靠自己看父进程（fake-child.ts）。
  process.on("exit", () => {
    for (const e of registry.values()) {
      try {
        if (scenarioProcessAlive(e)) kill(e);
      } catch {
        // 退出时尽力而为
      }
    }
  });
}

/**
 * 记下这个服务登记的进程：现在库里还标着 running 的（崩溃前的残留，按启动时间核对过的），以后每个 process.updated。
 * owner 是场景（`spawnedBy` 按它查），stopped 说它停了没有。返回取消订阅的函数。
 */
export function trackScenarioProcesses(app: OpenDots, owner: object, stopped: () => boolean): () => void {
  hookExit();
  const add = (p: ManagedProcess, inherited: boolean) => {
    if (p.status !== "running") {
      registry.delete(p.id);
      return;
    }
    // 远端进程由远端助手清理；其 PID 与本机没有对应关系。
    if (p.machineId !== null || registry.has(p.id)) return;
    const base: ScenarioProcess = { processId: p.id, pid: p.pid, startedAtOs: p.startedAtOs, container: p.container };
    let ticks: number | null = null;
    if (hasProc()) {
      const st = readStat(p.pid);
      // 刚起的：现在就是它，记下启动时刻。继承来的：pid 可能早被别的进程用了，启动时间对得上才认。
      if (!st || (inherited && startIso(st.ticks) !== p.startedAtOs)) return;
      ticks = st.ticks;
    }
    registry.set(p.id, {
      ...base, owner, ticks, stopped,
      cleanupWindows: async () => {
        await app.processes.terminate(p.id, "restart_cleanup");
        // terminate 处理内存里仍受管的进程；继承来的记录和崩溃残留交给后端核对 Job/创建时间。
        const gone = await app.processes.cleanupLeftovers([p]);
        if (!gone.includes(p.id)) throw new Error(`场景结束后确认不了 Windows 进程容器已清空：${p.id}（${p.container}）`);
      },
    });
  };
  for (const p of app.store.find("processes", { status: "running" })) add(p, true);
  return app.bus.subscribe((e) => {
    if (e.body.type === "process.updated") add(e.body.payload as ManagedProcess, false);
  });
}

/** 这个场景记下的进程（不管还活没活着；close 之后收掉的就不在了）。 */
export function spawnedBy(owner: object): ScenarioProcess[] {
  return [...registry.values()].filter((e) => e.owner === owner).map(({ processId, pid, startedAtOs, container }) => ({ processId, pid, startedAtOs, container }));
}

/**
 * 收尾：主人已经停了的场景记下的进程，还活着的结束掉，等它们真的没了。返回这次结束掉的。
 * 主人还在跑的（比如重启以后接手的新场景）不碰。等了 timeoutMs 还在的抛错（说明真的收不掉）。
 */
export async function reapScenarioProcesses(timeoutMs = 10_000): Promise<ScenarioProcess[]> {
  const killed: Entry[] = [];
  for (const e of registry.values()) {
    if (!e.stopped()) continue;
    if (process.platform === "win32") {
      await e.cleanupWindows();
      registry.delete(e.processId);
      killed.push(e);
      continue;
    }
    if (scenarioProcessAlive(e)) {
      kill(e);
      killed.push(e);
    } else registry.delete(e.processId);
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // Windows 的旧 PID 即使又存在，也可能已经属于另一个进程；Job 清理成功才是退出证据。
    const left = process.platform === "win32" ? [] : killed.filter((e) => scenarioProcessAlive(e));
    if (left.length === 0) break;
    if (Date.now() > deadline) throw new Error(`场景结束后这些子进程收不掉：${left.map((e) => `${e.pid}（${e.container}）`).join("、")}`);
    // 等内核把它们收走（SIGKILL 之后很快）：不是等某个状态的事件，只能看 /proc
    await new Promise((r) => setTimeout(r, 20));
  }
  for (const e of killed) registry.delete(e.processId);
  return killed.map(({ processId, pid, startedAtOs, container }) => ({ processId, pid, startedAtOs, container }));
}
