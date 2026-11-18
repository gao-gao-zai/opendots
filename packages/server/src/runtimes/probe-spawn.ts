// SPDX-License-Identifier: GPL-3.0-or-later
// 检测进程经进程管理器起（m4-spec 7.1、第 15 节第 15 条）：ACP、Claude 的检测各自起一两个短命的进程，
// 以前直接 spawn，不在 processes 表里也不在平台的容器里，平台检测时崩溃就成了孤儿。这里把适配器要的 ProbeSpawn
// 接到进程管理器上：登记为 owner_kind=runtime 的进程、放进它自己的容器，重启时按记录清理；结束时整棵树一起结束。
// 进程管理器起进程是异步的，适配器的 ProbeSpawn 是同步的：起好之前写进标准输入的先排着，起不来时报 error。
import type { ProbeChild as AcpProbeChild, ProbeSpawn as AcpProbeSpawn } from "@opendots/adapter-acp";
import type { ProbeSpawn as ClaudeProbeSpawn } from "@opendots/adapter-claude";
import type { ManagedChild, ProcessManager } from "@opendots/contracts";
import { CommandNotFoundError } from "../process/resolve.ts";

type DataListener = (chunk: string) => void;
type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;
type ErrorListener = (err: Error & { code?: string }) => void;

/** 找不到命令时带上 ENOENT：适配器据此报"没有安装"（和直接 spawn 的报错一样）。 */
function spawnError(e: unknown): Error & { code?: string } {
  const err: Error & { code?: string } = e instanceof Error ? e : new Error(String(e));
  if (e instanceof CommandNotFoundError && err.code === undefined) err.code = "ENOENT";
  return err;
}

/**
 * 给条目 runtimeId 的检测用的 ProbeSpawn。cwd 不给时（Claude 的检测）用 fallbackCwd。
 * kill 不分信号，一律由进程管理器结束整棵树（它先 SIGTERM，等不到再 SIGKILL）。
 */
export function managedProbeSpawn(processes: ProcessManager, runtimeId: string, fallbackCwd: string): AcpProbeSpawn & ClaudeProbeSpawn {
  return (command, args, opts) => {
    const out: DataListener[] = [];
    const err: DataListener[] = [];
    const exits: ExitListener[] = [];
    const errors: ErrorListener[] = [];
    let child: ManagedChild | null = null;
    let failed = false;
    let killed = false;
    let stdinEnded = false;
    const queued: string[] = [];
    const kill = (c: ManagedChild) => void processes.terminate(c.processId, "stop").catch(() => {});

    processes
      .spawn({ owner: { kind: "runtime", id: runtimeId }, agentId: null, generation: 0, command, args, cwd: opts.cwd ?? fallbackCwd, env: opts.env })
      .then(
        (c) => {
          child = c;
          c.onStdout((s) => {
            for (const l of out) l(s);
          });
          c.onStderr((s) => {
            for (const l of err) l(s);
          });
          for (const d of queued.splice(0)) c.write(d);
          if (stdinEnded) c.closeStdin();
          void c.exited.then((st) => {
            for (const l of exits) l(st.code, st.signal as NodeJS.Signals | null);
          });
          if (killed) kill(c);
        },
        (e: unknown) => {
          failed = true;
          const x = spawnError(e);
          for (const l of errors) l(x);
        },
      );

    const probeChild: AcpProbeChild = {
      stdout: { on: (_event: "data", cb: (chunk: Buffer | string) => void) => out.push((s) => cb(s)) },
      stderr: { on: (_event: "data", cb: (chunk: Buffer | string) => void) => err.push((s) => cb(s)) },
      stdin: {
        write: (data: string) => {
          if (child) child.write(data);
          else if (!failed && !stdinEnded) queued.push(data);
        },
        end: () => {
          if (stdinEnded) return;
          stdinEnded = true;
          child?.closeStdin();
        },
      },
      on: ((event: "exit" | "error", cb: ExitListener | ErrorListener) => {
        if (event === "exit") exits.push(cb as ExitListener);
        else errors.push(cb as ErrorListener);
      }) as AcpProbeChild["on"],
      kill: () => {
        killed = true;
        if (child) kill(child);
      },
    };
    return probeChild;
  };
}
