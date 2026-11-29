// SPDX-License-Identifier: GPL-3.0-or-later
// 找一个运行的整棵进程树、杀掉、确认没了（m7-spec 4.1、4.3、4.4）。
//
// 一个运行的进程从这几处找，合起来再按父进程号往下找全部后代：
//   - 根进程：pid 在，并且启动时间（时钟滴答）对得上；
//   - 容器：cgroup 方式（systemd 的 scope、自建的 cgroup）看 cgroup 里有没有进程；进程组方式看进程组；
//   - 环境变量标记 `OPENDOTS_RUN=<值>`（进程组方式、以及还没写完整记录的）：扫 /proc/*/environ，
//     兜住 `bwrap --new-session` 这种逃出进程组、父进程又退出的（实测 X5、X6）；
//   - 进程组方式下运行中定期记下的后代（pid + 启动时间），兜住清空了环境的。
// 杀：cgroup 写 cgroup.kill；进程组 `kill -KILL -<pgid>`；找到的每个 pid 逐个 SIGKILL。每一轮重新找，直到一个不剩或者到时限。
import { cgroupKill, cgroupPopulated } from "@opendots/server/process/cgroup";
import { collectTree } from "@opendots/server/process/proctable";
import type { Descendant } from "./records.ts";
import { hashCmdline, isAliveState, type ProcEntry, type ProcFs } from "./procfs.ts";

/** 环境变量标记的名字。名字里不能有 KEY、SECRET、TOKEN：Codex 默认按这些词过滤环境（实测 X6）。 */
export const MARKER_ENV = "OPENDOTS_RUN";

export function markerEnvEntry(value: string): string {
  return `${MARKER_ENV}=${value}`;
}

export interface RunTarget {
  /** `cgroup:<目录>`、`pgid:<n>`；还没起来的为 null。 */
  container: string | null;
  pid: number | null;
  startTicks: number | null;
  cmdlineHash: string;
  /** 标记的值（不带名字）。 */
  marker: string;
  descendants: readonly Descendant[];
  /**
   * 根进程一定是我们的（这条连接起的、还没被回收的子进程）：启动时间对得上就算，不看命令行（进程可能改了自己的 title）。
   * 上一次留下的记录为 false：照 4.4 的表，启动时间和命令行都对得上才算"还在"，只对得上启动时间的算"不知道"，不杀。
   */
  trustRoot?: boolean;
}

export type RootState =
  /** pid 在，启动时间和命令行都对得上。 */
  | "match"
  /** pid 在、启动时间对得上，命令行不一样（换了命令行，或者 exec 了别的）。 */
  | "changed"
  /** pid 不在，或者启动时间不一样（pid 被别的进程用了）。 */
  | "absent";

export interface RunProbe {
  root: RootState;
  /** cgroup 方式：cgroup 里还有进程；进程组方式：进程组里还有活着的。 */
  containerAlive: boolean;
  /** 这个运行的、还活着的进程（不含僵尸）。 */
  alive: number[];
}

export interface KillerOptions {
  procfs: ProcFs;
  /** 只认这个前缀下面、路径里带本实例键的 cgroup（防记录被改过后误杀别人的）。 */
  cgroupRoot: string;
  instanceKey: string;
  /** 进程组方式：扫环境变量标记。 */
  scanMarkers: boolean;
  log?: (line: string) => void;
  /** 测试注入。 */
  signal?: (pid: number, sig: NodeJS.Signals) => void;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });

function defaultSignal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // 已经没了，或者不是我们的
  }
}

export class Killer {
  private readonly o: KillerOptions;
  constructor(o: KillerOptions) {
    this.o = o;
  }

  /** cgroup 容器的目录；不是 cgroup、或者不像本实例的，返回 null。 */
  cgroupDir(container: string | null): string | null {
    if (container === null || !container.startsWith("cgroup:")) return null;
    const dir = container.slice("cgroup:".length);
    if (!dir.startsWith(`${this.o.cgroupRoot}/`) || dir.split("/").includes("..")) return null;
    if (!dir.split("/").some((seg) => seg.startsWith(`opendots-${this.o.instanceKey}`))) return null;
    return dir;
  }

  pgid(container: string | null): number | null {
    const m = container === null ? null : /^pgid:([1-9]\d{0,9})$/.exec(container);
    return m === null ? null : Number(m[1]);
  }

  /** 看一眼这个运行还剩什么。 */
  async probe(t: RunTarget, opts: { forceMarkers?: boolean } = {}): Promise<RunProbe> {
    const procs = await this.o.procfs.list();
    const by = new Map<number, ProcEntry>(procs.map((p) => [p.pid, p]));
    const live = (pid: number, ticks: number | null): boolean => {
      const p = by.get(pid);
      return p !== undefined && isAliveState(p.state) && (ticks === null || p.startTicks === ticks);
    };
    const seeds = new Set<number>();

    let root: RootState = "absent";
    if (t.pid !== null && t.startTicks !== null && live(t.pid, t.startTicks)) {
      const raw = await this.o.procfs.cmdline(t.pid);
      root = raw !== null && hashCmdline(raw) === t.cmdlineHash ? "match" : "changed";
      if (root === "match" || t.trustRoot === true) seeds.add(t.pid);
    }

    let containerAlive = false;
    let groupId: number | null = null;
    const dir = this.cgroupDir(t.container);
    if (dir !== null) {
      containerAlive = await cgroupPopulated(dir);
    } else {
      const g = this.pgid(t.container);
      // 进程组号就是组长的 pid。组长还在、启动时间却不一样：这个号已经是别人的进程组了，不认。
      // 组长不在、组里还有进程：pid 在被当成进程组号用的时候不会分给新进程，组还是我们的。
      if (g !== null) {
        const leader = by.get(g);
        const leaderOk = leader === undefined || !isAliveState(leader.state) || t.startTicks === null || leader.startTicks === t.startTicks;
        if (leaderOk) {
          groupId = g;
          for (const p of procs) if (p.pgid === g && isAliveState(p.state)) seeds.add(p.pid);
        }
      }
    }

    if (this.o.scanMarkers || opts.forceMarkers === true || t.container === null) {
      const found = await this.o.procfs.scanMarkers([markerEnvEntry(t.marker)]);
      for (const pid of found.get(markerEnvEntry(t.marker)) ?? []) if (live(pid, null)) seeds.add(pid);
    }
    for (const d of t.descendants) if (live(d.pid, d.startTicks)) seeds.add(d.pid);

    const tree = collectTree(procs, seeds, null);
    const alive = [...tree].filter((pid) => live(pid, null));
    if (groupId !== null && alive.length > 0) containerAlive = true;
    return { root, containerAlive, alive };
  }

  /** 这个运行一个活着的都没有了。 */
  async gone(t: RunTarget): Promise<boolean> {
    const p = await this.probe(t);
    return !p.containerAlive && p.alive.length === 0 && p.root === "absent";
  }

  /**
   * 杀整棵树，最多等到 deadline（Date.now() 的毫秒数）。返回 true 是确认没了。
   * 根进程的启动时间、命令行对不上（pid 被别人用了）时不杀它，只杀找得到的、确认属于这个运行的进程。
   */
  async kill(t: RunTarget, deadline: number): Promise<boolean> {
    const sig = this.o.signal ?? defaultSignal;
    const dir = this.cgroupDir(t.container);
    const g = this.pgid(t.container);
    let wait = 5;
    let lastCgroupKill = 0;
    for (;;) {
      const p = await this.probe(t);
      if (!p.containerAlive && p.alive.length === 0) return true;
      if (dir !== null && p.containerAlive && Date.now() - lastCgroupKill >= 1000) {
        lastCgroupKill = Date.now();
        await cgroupKill(dir).catch((err: unknown) => this.o.log?.(`写 cgroup.kill 失败：${dir}：${String(err)}`));
      }
      if (g !== null && p.containerAlive) sig(-g, "SIGKILL");
      for (const pid of p.alive) sig(pid, "SIGKILL");
      if (Date.now() >= deadline) return false;
      await sleep(Math.min(wait, Math.max(1, deadline - Date.now())));
      wait = Math.min(wait * 2, 200);
    }
  }

  /** 进程组方式：现在这个运行的后代（pid + 启动时间），给运行记录的 descendants。 */
  async snapshotDescendants(t: RunTarget): Promise<Descendant[]> {
    const p = await this.probe(t);
    const out: Descendant[] = [];
    for (const pid of p.alive) {
      const s = await this.o.procfs.stat(pid);
      if (s !== null && isAliveState(s.state)) out.push({ pid, startTicks: s.startTicks });
    }
    return out.sort((a, b) => a.pid - b.pid);
  }
}
