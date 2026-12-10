// SPDX-License-Identifier: GPL-3.0-or-later
// 进程组方案：macOS 的做法，也是 Linux 上没有可用 cgroup 时的后备（4.5、D-138）。
// 结束时按进程组加父进程号找出整棵树逐个 SIGKILL，再核对确实都没了。另开会话、父进程又已经退出的后代找不到。
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type { Writable } from "node:stream";
import type { ManagedProcess } from "@opendots/contracts";
import type { Logger } from "./api.ts";
import { assertLocalRecord, delay, type Backend, type ContainerHandle, type LaunchInput, type Launched } from "./backend.ts";
import { aliveIn, collectTree, type ProcTable } from "./proctable.ts";
import { posixSplit } from "./quote.ts";

/** 启动子进程，等到 spawn 或 error 事件。 */
export function spawnChild(file: string, args: string[], opts: SpawnOptions): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, opts);
    } catch (e) {
      reject(e);
      return;
    }
    const onError = (e: Error) => {
      child.off("spawn", onSpawn);
      reject(e);
    };
    const onSpawn = () => {
      child.off("error", onError);
      child.on("error", () => {});
      resolve(child);
    };
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
}

function trySignal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // 已经结束，或者不是我们的。
  }
}

/**
 * 结束进程组 pgid 和 roots 下面的整棵树，直到确认一个活着的都没有。
 * 每一轮重新读进程表，补上结束过程中新冒出来的后代。
 */
export async function killProcessTree(table: ProcTable, pgid: number, roots: number[], logger?: Logger): Promise<void> {
  const known = new Set<number>(roots);
  const started = Date.now();
  let wait = 5;
  let warned = false;
  for (;;) {
    const procs = await table.list();
    const tree = collectTree(procs, known, pgid);
    const alive = aliveIn(procs, tree);
    if (alive.length === 0) return;
    trySignal(-pgid, "SIGKILL");
    for (const pid of alive) {
      known.add(pid);
      trySignal(pid, "SIGKILL");
    }
    await delay(wait);
    wait = Math.min(wait * 2, 200);
    if (!warned && Date.now() - started > 10_000) {
      warned = true;
      logger?.warn("进程树结束得很慢，还在重试", { pgid, alive });
    }
  }
}

export interface PgroupBackendOptions {
  table: ProcTable;
  platform: NodeJS.Platform;
  logger?: Logger;
  /** 写进 strategy() 的名字。 */
  name: string;
}

export function createPgroupBackend(opts: PgroupBackendOptions): Backend {
  const { table, logger } = opts;

  const handleFor = async (child: ChildProcess): Promise<ContainerHandle> => {
    const pid = child.pid!;
    // 根进程被回收以后进程号可能被复用，之后只按进程组找。
    let reaped = child.exitCode !== null || child.signalCode !== null;
    child.once("exit", () => (reaped = true));
    const startedAtOs = (await table.startTime(pid)) ?? new Date().toISOString();
    return {
      pid,
      container: `pgid:${pid}`,
      startedAtOs,
      ensureGone: (rootExited) => killProcessTree(table, pid, rootExited || reaped ? [] : [pid], logger),
      release: async () => {},
    };
  };

  return {
    strategy: async () => opts.name,
    async launch(input: LaunchInput): Promise<Launched> {
      const extra = input.extraEmptyPipes && input.extraEmptyPipes.count > 0 ? input.extraEmptyPipes : null;
      if (extra) {
        if (!Number.isInteger(extra.startFd) || extra.startFd < 3 || !Number.isInteger(extra.count) || extra.count < 1) {
          throw new Error(`extraEmptyPipes 参数无效：startFd=${extra.startFd}, count=${extra.count}`);
        }
      }
      const stdio: ("pipe" | "ignore")[] = ["pipe", "pipe", "pipe"];
      if (extra) {
        for (let fd = 3; fd < extra.startFd; fd++) stdio.push("ignore");
        for (let i = 0; i < extra.count; i++) stdio.push("pipe");
      }
      const child = await spawnChild(input.argv[0], input.argv.slice(1), {
        cwd: input.cwd,
        env: input.env,
        stdio,
        // 新的会话和进程组，进程组号就是它的进程号。
        detached: true,
      });
      if (extra) {
        for (let i = 0; i < extra.count; i++) {
          const s = child.stdio[extra.startFd + i] as Writable;
          s.on("error", () => {});
          s.end();
        }
      }
      return { child, stdin: child.stdin!, stdout: child.stdout!, stderr: child.stderr!, ready: handleFor(child) };
    },
    async cleanupRecord(rec: ManagedProcess): Promise<boolean> {
      assertLocalRecord(rec);
      const m = /^pgid:(\d+)$/.exec(rec.container);
      if (!m) return false;
      const pgid = Number(m[1]);
      // 按启动时间和命令行核对，防止进程号被复用后杀错（D-138 第 2 点）。
      const start = await table.startTime(rec.pid);
      if (start === null || start !== rec.startedAtOs) return true;
      const argv = await table.argv(rec.pid);
      if (!argv || !sameCommand(argv, rec.commandLine, opts.platform)) return true;
      await killProcessTree(table, pgid, [rec.pid], logger);
      return true;
    },
    async cleanupOrphans() {},
    // 平台的 git 起在各自的进程组里（detached）、不登记，崩溃前的那些找不到，确认不了它们已经结束（6.7）。
    async cleanupPlatform() {
      return false;
    },
  };
}

/** /proc 给的是参数列表；macOS 的 ps 只给空格拼起来的一行。 */
export function sameCommand(argv: string[], commandLine: string, platform: NodeJS.Platform): boolean {
  let recorded: string[];
  try {
    recorded = posixSplit(commandLine);
  } catch {
    return false;
  }
  if (platform === "darwin") return argv.length === 1 && argv[0] === recorded.join(" ");
  return argv.length === recorded.length && argv.every((a, i) => a === recorded[i]);
}
