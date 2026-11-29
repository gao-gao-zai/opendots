// SPDX-License-Identifier: GPL-3.0-or-later
// 检测进程经进程管理器起（m4-spec 7.1、第 15 节第 15 条）：ACP、Claude 的检测各自起一两个短命的进程，
// 以前直接 spawn，不在 processes 表里也不在平台的容器里，平台检测时崩溃就成了孤儿。这里把适配器要的 ProbeSpawn
// 接到进程管理器上：登记为 owner_kind=runtime 的进程、放进它自己的容器，重启时按记录清理；结束时整棵树一起结束。
// 进程管理器起进程是异步的，适配器的 ProbeSpawn 是同步的：起好之前写进标准输入的先排着，起不来时报 error。
import type { ProbeChild as AcpProbeChild, ProbeSpawn as AcpProbeSpawn } from "@opendots/adapter-acp";
import type { ProbeSpawn as ClaudeProbeSpawn } from "@opendots/adapter-claude";
import type { ManagedChild, ProcessManager, SpawnMachine } from "@opendots/contracts";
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
 * machine：在哪台机器上起（m7-spec 3.2：服务器上的条目的检测经助手起）；不给是本机。
 */
export function managedProbeSpawn(
  processes: Pick<ProcessManager, "spawn" | "terminate">,
  runtimeId: string,
  fallbackCwd: string,
  machine: SpawnMachine = { kind: "local" },
): AcpProbeSpawn & ClaudeProbeSpawn {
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
      .spawn({ machine, owner: { kind: "runtime", id: runtimeId }, agentId: null, generation: 0, command, args, cwd: opts.cwd ?? fallbackCwd, env: opts.env })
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

/** 关上以后再起检测进程时的错误（适配器当成"起不来"，这一步很快失败，不再往下等）。 */
export class ProbesClosedError extends Error {
  constructor() {
    super("服务正在关闭，不再起检测进程");
    this.name = "ProbesClosedError";
  }
}

/** 能关上的检测进程入口（closableProbeProcesses）。 */
export interface ClosableProbeProcesses {
  /** 给 managedProbeSpawn 用：关上以前照常经进程管理器起，关上以后一律报 ProbesClosedError。 */
  readonly processes: Pick<ProcessManager, "spawn" | "terminate">;
  /**
   * 关上（m5-spec 10.3 第 2 步：静默返回以后不会再有东西启动）：之后不再起新的检测进程；正在起的等它起好，
   * 和已经在跑的一起结束掉（整棵树）。结束完 resolve，不抛错。可以调多次。
   */
  close(): Promise<void>;
}

/**
 * 包一层进程管理器，给不收中止信号的检测用（Codex 的 probeCodex：--version、login status、app-server 一步接一步，
 * 当前一步的进程被结束了它会接着起下一步）。关上以后起新的一律失败，正在跑的结束掉：probeCodex 每一步都很快失败、返回。
 */
export function closableProbeProcesses(processes: Pick<ProcessManager, "spawn" | "terminate">): ClosableProbeProcesses {
  let closed = false;
  const starting = new Set<Promise<unknown>>();
  const live = new Set<string>();
  const end = (id: string) => processes.terminate(id, "stop").catch(() => {});
  return {
    processes: {
      async spawn(spec) {
        if (closed) throw new ProbesClosedError();
        const p = processes.spawn(spec);
        starting.add(p);
        try {
          const child = await p;
          live.add(child.processId);
          void child.exited.then(
            () => live.delete(child.processId),
            () => live.delete(child.processId),
          );
          // 起的途中关上了：close() 可能已经数过 live，这里自己结束它
          if (closed) void end(child.processId);
          return child;
        } finally {
          starting.delete(p);
        }
      },
      terminate: (id, reason) => processes.terminate(id, reason),
    },
    async close() {
      closed = true;
      await Promise.allSettled(starting);
      await Promise.all([...live].map(end));
    },
  };
}
