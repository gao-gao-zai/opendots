// SPDX-License-Identifier: GPL-3.0-or-later
// 单实例锁（m7-spec 4.4 第 1 步）：`helper.lock` + `helper.pid`。
//
// Node 没有 flock，这里用 O_EXCL 建锁文件，内容是拿锁的助手的 pid 和启动时间（时钟滴答），效果照 4.4：
//   - 建得出来：拿到了，再写 helper.pid。
//   - 建不出来：读 helper.pid（没有就读锁文件里的 pid），核对它的命令行确实是这个实例的助手、启动时间和锁文件里的一样，
//     发 SIGTERM，等 15 秒，还在就 SIGKILL，然后删锁再拿。
//   - 核对对不上（进程没了、pid 被别的进程用了）：锁是上一个助手被 SIGKILL 留下的，直接删 helper.pid 和锁，重拿。
// 放锁：锁文件还是自己的才删。
import { open, readFile, rm } from "node:fs/promises";
import { posix } from "node:path";
import { NONCE_RE } from "../protocol/constants.ts";
import { isAliveState, type ProcFs, splitCmdline } from "./procfs.ts";

export interface LockOptions {
  lockFile: string;
  pidFile: string;
  instanceId: string;
  procfs: ProcFs;
  log: (line: string) => void;
  /** 发了 SIGTERM 之后等多久再 SIGKILL（4.4：15 秒）。 */
  termWaitMs?: number;
  /** 测试注入。 */
  signal?: (pid: number, sig: NodeJS.Signals) => void;
  /** 自己的 pid（测试注入）。 */
  selfPid?: number;
}

interface LockContent {
  pid: number;
  startTicks: number;
}

/** 命令行像不像这个实例的助手：`node … <助手>.mjs <实例编号> <随机数>`（main.ts、helperArgv）。 */
export function isHelperArgv(argv: readonly string[], instanceId: string): boolean {
  for (let i = 1; i + 2 < argv.length; i++) {
    const script = argv[i] as string;
    if (posix.basename(script).endsWith(".mjs") || script.endsWith(".ts")) {
      if (argv[i + 1] === instanceId && NONCE_RE.test(argv[i + 2] as string)) return true;
    }
  }
  return false;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function parseLock(text: string): LockContent | null {
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v !== "object" || v === null) return null;
    const { pid, startTicks } = v as Record<string, unknown>;
    if (!Number.isInteger(pid) || (pid as number) < 1 || !Number.isInteger(startTicks)) return null;
    return { pid: pid as number, startTicks: startTicks as number };
  } catch {
    return null;
  }
}

export class InstanceLock {
  private readonly o: LockOptions;
  private held: string | null = null;

  constructor(o: LockOptions) {
    this.o = o;
  }

  get isHeld(): boolean {
    return this.held !== null;
  }

  private signal(pid: number, sig: NodeJS.Signals): void {
    if (this.o.signal) return this.o.signal(pid, sig);
    try {
      process.kill(pid, sig);
    } catch {
      // 已经没了
    }
  }

  private async tryCreate(content: string): Promise<boolean> {
    try {
      const fh = await open(this.o.lockFile, "wx", 0o600);
      try {
        await fh.writeFile(content);
        await fh.sync();
      } finally {
        await fh.close();
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  }

  /** 锁的主人还活着、确实是这个实例的助手：返回它的 pid 和启动时间。 */
  private async liveHolder(): Promise<{ pid: number; startTicks: number } | null> {
    const lock = parseLock(await readFile(this.o.lockFile, "utf8").catch(() => ""));
    const pidText = await readFile(this.o.pidFile, "utf8").catch(() => null);
    const pid = pidText !== null && /^\d{1,10}\s*$/.test(pidText) ? Number(pidText.trim()) : (lock?.pid ?? null);
    if (pid === null || pid === (this.o.selfPid ?? process.pid)) return null;
    const st = await this.o.procfs.stat(pid);
    if (st === null || !isAliveState(st.state)) return null;
    if (lock !== null && lock.pid === pid && lock.startTicks !== st.startTicks) return null;
    const raw = await this.o.procfs.cmdline(pid);
    if (raw === null || !isHelperArgv(splitCmdline(raw), this.o.instanceId)) return null;
    return { pid, startTicks: st.startTicks };
  }

  private async waitGone(pid: number, startTicks: number, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      const st = await this.o.procfs.stat(pid);
      if (st === null || !isAliveState(st.state) || st.startTicks !== startTicks) return true;
      if (Date.now() >= until) return false;
      await sleep(50);
    }
  }

  /** 拿锁。拿不到（另一个新助手同时在抢、或者老助手杀不掉）抛错。 */
  async acquire(): Promise<void> {
    const selfPid = this.o.selfPid ?? process.pid;
    const self = await this.o.procfs.stat(selfPid);
    const content = `${JSON.stringify({ pid: selfPid, startTicks: self?.startTicks ?? 0 })}\n`;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (await this.tryCreate(content)) {
        this.held = content;
        await rm(this.o.pidFile, { force: true });
        const fh = await open(this.o.pidFile, "w", 0o600);
        try {
          await fh.writeFile(`${selfPid}\n`);
          await fh.sync();
        } finally {
          await fh.close();
        }
        return;
      }
      const before = await readFile(this.o.lockFile, "utf8").catch(() => null);
      const holder = await this.liveHolder();
      if (holder !== null) {
        this.o.log(`上一个助手（pid ${holder.pid}）还在，发 SIGTERM`);
        this.signal(holder.pid, "SIGTERM");
        if (!(await this.waitGone(holder.pid, holder.startTicks, this.o.termWaitMs ?? 15_000))) {
          this.o.log(`上一个助手（pid ${holder.pid}）15 秒没退，发 SIGKILL`);
          this.signal(holder.pid, "SIGKILL");
          if (!(await this.waitGone(holder.pid, holder.startTicks, 5_000))) throw new Error(`上一个助手（pid ${holder.pid}）杀不掉`);
        }
      } else {
        this.o.log("锁是上一个助手留下的（进程已经不在），删掉重拿");
      }
      // 老助手收尾时会自己删锁；没删（被 SIGKILL）就由这里删。内容变了说明别人刚拿到，不删，下一轮重新看。
      const now = await readFile(this.o.lockFile, "utf8").catch(() => null);
      if (now !== null && now === before) {
        await rm(this.o.pidFile, { force: true });
        await rm(this.o.lockFile, { force: true });
      }
    }
    throw new Error("拿不到单实例锁");
  }

  /** 放锁（4.3 第 5 步）。锁文件已经不是自己的就不动。 */
  async release(): Promise<void> {
    const mine = this.held;
    if (mine === null) return;
    this.held = null;
    const now = await readFile(this.o.lockFile, "utf8").catch(() => null);
    if (now !== mine) return;
    await rm(this.o.pidFile, { force: true });
    await rm(this.o.lockFile, { force: true });
  }
}
