// SPDX-License-Identifier: GPL-3.0-or-later
// 进程管理器（m1-spec 4.5、5.2、5.8 第 1 步、6.7）：启动受管进程并登记（process.started），
// 结束整棵进程树，确认结束后提交 process.exited；启动时清理残留；平台的 git 放进专用容器。
// 里程碑 7（m7-spec 3.2、4.10、12.4）：在最外层按 SpawnSpec.machine 分派。本机照旧；远端的整个交给 RemoteProcessManager
// （S/remote/backend.ts），resolveArgv、windowsJoin、selectBackend 一步都不走。启动时的清理跳过远端记录。
import type {
  Command,
  CommandBody,
  CommandOutcome,
  ManagedChild,
  ManagedExit,
  ManagedProcess,
  ProcessOwnerKind,
  SpawnSpec,
  TerminateReason,
} from "@opendots/contracts";
import { ids as cmdIds, isRemoteProcessContainer } from "@opendots/contracts";
import type { Clock, CommandSink, IdGen, Paths } from "../types.ts";
import { PlatformCommandError, type Logger, type PlatformProcessManager, type PlatformRunResult, type RunPlatformOptions } from "./api.ts";
import { delay, waitExit, type Backend, type ContainerHandle, type Launched } from "./backend.ts";
import { createLinuxBackend, type LinuxBackendOptions } from "./linux.ts";
import { OutputFanout } from "./output.ts";
import { createPgroupBackend } from "./pgroup.ts";
import { darwinProcTable } from "./proctable.ts";
import { posixJoin, windowsJoin } from "./quote.ts";
import { resolveCommand } from "./resolve.ts";
import { createWindowsBackend, type WindowsBackendOptions } from "./windows.ts";

export interface ProcessManagerDeps {
  sink: CommandSink;
  ids: IdGen;
  clock: Clock;
  platform: NodeJS.Platform;
  paths: Paths;
  logger?: Logger;
  /** 测试用：直接给一个平台实现。 */
  backend?: Backend;
  linux?: Omit<LinuxBackendOptions, "dataDir" | "logger">;
  windows?: Omit<WindowsBackendOptions, "dataDir" | "logger">;
  /** 进程树确认结束后，最多再等多久让输出管道关闭（毫秒）。 */
  streamCloseTimeoutMs?: number;
  /**
   * 服务器上的进程（m7-spec 3.2）：SpawnSpec.machine 是 remote 的交给它。不给时远端的一律拒绝。
   * 给函数是因为连接管理在进程管理器之后才建（app.ts）。
   */
  remote?: RemoteProcesses | (() => RemoteProcesses | null);
}

/** 进程管理器分派给远端的那一半（RemoteProcessManager 的结构）。 */
export interface RemoteProcesses {
  spawn(spec: SpawnSpec): Promise<ManagedChild>;
  terminate(processId: string, reason: TerminateReason): Promise<void>;
  terminateOwner(ownerKind: ProcessOwnerKind, ownerId: string, reason: TerminateReason): Promise<string[]>;
  has(processId: string): boolean;
  /** 启动时清理残留：远端的在本机确认不了，返回 false；不是远端的记录抛错。 */
  cleanupRecord(rec: ManagedProcess): Promise<boolean>;
}

/** 这条记录是不是服务器上的进程（container 以 remote: 开头，或者带 machineId）。 */
export function isRemoteRecord(rec: Pick<ManagedProcess, "container"> & { machineId?: string | null }): boolean {
  return isRemoteProcessContainer(rec.container) || (rec.machineId ?? null) !== null;
}

interface Entry {
  processId: string;
  ownerKind: ProcessOwnerKind;
  ownerId: string;
  agentId: string | null;
  handle: ContainerHandle | null;
  /** process.started 已被接受。 */
  started: boolean;
  rootExited: boolean;
  terminateReason: TerminateReason | null;
  /** 生命周期完成；可信退出屏障失败时拒绝，记录继续保留。 */
  settled: Promise<void>;
}

const noopLogger: Logger = { warn: () => {}, error: () => {} };

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
}

function selectBackend(deps: ProcessManagerDeps, logger: Logger): Backend {
  if (deps.backend) return deps.backend;
  switch (deps.platform) {
    case "linux":
      return createLinuxBackend({ dataDir: deps.paths.dataDir, logger, ...deps.linux });
    case "win32":
      return createWindowsBackend({ dataDir: deps.paths.dataDir, logger, ...deps.windows });
    case "darwin":
      return createPgroupBackend({ table: darwinProcTable(), platform: "darwin", logger, name: "darwin-pgroup" });
    default:
      logger.warn(`平台 ${deps.platform} 没有专门的进程隔离，按 macOS 的进程组方式处理`);
      return createPgroupBackend({ table: darwinProcTable(), platform: deps.platform, logger, name: "pgroup" });
  }
}

export function createProcessManager(deps: ProcessManagerDeps): PlatformProcessManager {
  const logger = deps.logger ?? noopLogger;
  const backend = selectBackend(deps, logger);
  const entries = new Map<string, Entry>();
  const streamCloseTimeoutMs = deps.streamCloseTimeoutMs ?? 5_000;
  const win = deps.platform === "win32";
  const remote = (): RemoteProcesses | null => (typeof deps.remote === "function" ? deps.remote() : (deps.remote ?? null));

  const submit = async (commandId: string, body: CommandBody): Promise<CommandOutcome> => {
    const cmd: Command = { commandId, actor: "process", issuedAt: deps.clock.now(), body };
    return deps.sink.submit(cmd);
  };

  /** 根进程退出不等于整棵树退出：确认失败时保留容器和未完成状态，持续重试。 */
  const ensureGoneAfterExit = async (handle: ContainerHandle, what: Record<string, unknown>) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await handle.ensureGone(true);
        return;
      } catch (e) {
        const retryInMs = Math.min(5_000, 200 * 2 ** Math.min(attempt - 1, 5));
        const meta = { ...what, container: handle.container, attempt, retryInMs, error: errText(e) };
        const message = "没能确认进程树已经结束，保留容器并继续等待";
        if (attempt < 5) logger.warn(message, meta);
        else logger.error(message, meta);
        await delay(retryInMs);
      }
    }
  };

  /** 等子进程的输出管道关闭；容器已经空了还不关，说明有句柄漏到了容器外，强行断开。 */
  const waitStreamsClosed = async (launched: Launched, closed: Promise<void>) => {
    let timedOut = false;
    await Promise.race([
      closed,
      delay(streamCloseTimeoutMs).then(() => {
        timedOut = true;
      }),
    ]);
    if (timedOut) {
      logger.warn("进程树已结束，但输出管道还没关闭，强行断开", { pid: launched.child.pid });
      launched.stdout.destroy();
      launched.stderr.destroy();
      launched.child.stdout?.destroy();
      launched.child.stderr?.destroy();
    }
  };

  const resolveArgv = (command: string, args: string[], env: Record<string, string>, cwd: string): [string, ...string[]] => {
    const file = resolveCommand(command, { env, cwd, platform: deps.platform, fallbackPath: process.env.PATH ?? "" });
    return [file, ...args];
  };

  const spawn = async (spec: SpawnSpec): Promise<ManagedChild> => {
    // 里程碑 7（m7-spec 3.2、12.4）：远端进程在这里就交给 RemoteProcessManager，
    // 绝不走下面本机的 resolveArgv、windowsJoin、selectBackend（它们用本机的 fs、PATH 和平台）。
    if (spec.machine.kind === "remote") {
      if (spec.beforeExit !== undefined) throw new Error("远端进程不支持本机 beforeExit 生命周期屏障");
      const r = remote();
      if (r === null) throw new Error(`还没接上服务器的进程管理，起不了服务器上的进程（机器 ${spec.machine.machineId}）`);
      return r.spawn(spec);
    }
    if (spec.machine.kind !== "local") throw new Error("SpawnSpec.machine 不认识");
    if (spec.beforeExit !== undefined && typeof spec.beforeExit !== "function") throw new Error("beforeExit 必须是可信生命周期回调");
    return spawnLocal(spec);
  };

  const spawnLocal = async (spec: SpawnSpec): Promise<ManagedChild> => {
    const processId = deps.ids.newId("process");
    const argv = resolveArgv(spec.command, spec.args, spec.env, spec.cwd);
    const commandLine = win ? windowsJoin(argv) : posixJoin(argv);
    const settled = deferred<void>();
    // The caller may observe only child.exited or only terminate(). Both waiters
    // must preserve the error without producing an unhandled rejection.
    void settled.promise.catch(() => {});
    const beforeExit = spec.beforeExit;
    const entry: Entry = {
      processId,
      ownerKind: spec.owner.kind,
      ownerId: spec.owner.id,
      agentId: spec.agentId,
      handle: null,
      started: false,
      rootExited: false,
      terminateReason: null,
      settled: settled.promise,
    };
    entries.set(processId, entry);
    const fail = (e: unknown): never => {
      entries.delete(processId);
      settled.resolve();
      throw e;
    };

    let launched: Launched;
    try {
      launched = await backend.launch({
        argv,
        cwd: spec.cwd,
        env: spec.env,
        target: { kind: "managed", processId },
        ...(spec.extraEmptyPipes ? { extraEmptyPipes: spec.extraEmptyPipes } : {}),
      });
    } catch (e) {
      return fail(e);
    }
    const onListenerError = (e: unknown) => logger.error("输出监听器出错", { processId, error: errText(e) });
    const out = new OutputFanout({ onListenerError });
    const err = new OutputFanout({ onListenerError });
    out.attach(launched.stdout);
    err.attach(launched.stderr);
    launched.stdin.on("error", () => {});
    const exitP = waitExit(launched.child);
    const closed = new Promise<void>((r) => launched.child.once("close", () => r()));

    let handle: ContainerHandle;
    try {
      handle = await launched.ready;
    } catch (e) {
      const tail = err.pendingText().trim().slice(-2000);
      return fail(new Error(`${errText(e)}${tail ? `：${tail}` : ""}`));
    }
    entry.handle = handle;
    if (entry.terminateReason !== null) void handle.ensureGone(false).catch(() => {});

    let outcome: CommandOutcome;
    try {
      outcome = await submit(cmdIds.processStarted(processId), {
        type: "process.started",
        payload: {
          processId,
          ownerKind: spec.owner.kind,
          ownerId: spec.owner.id,
          agentId: spec.agentId,
          generation: spec.generation,
          pid: handle.pid,
          startedAtOs: handle.startedAtOs,
          commandLine,
          container: handle.container,
          // 本机的进程管理器只起本机进程（远端的由 RemoteProcessManager 提交，P1 块）。
          machineId: null,
        },
      });
    } catch (e) {
      outcome = { status: "rejected", commandId: cmdIds.processStarted(processId), code: "internal", message: errText(e), duplicate: false };
    }
    if (outcome.status !== "accepted") {
      // 没登记上的进程崩溃后没法清理，不能留着。
      await handle.ensureGone(false).catch(() => {});
      await exitP;
      await ensureGoneAfterExit(handle, { processId });
      await waitStreamsClosed(launched, closed);
      await handle.release().catch(() => {});
      return fail(new Error(`process.started 没有被接受：${outcome.message}`));
    }
    entry.started = true;

    const exited = deferred<ManagedExit>();
    void exited.promise.catch(() => {});
    void (async () => {
      try {
        const st = await exitP;
        entry.rootExited = true;
        await ensureGoneAfterExit(handle, { processId });
        await waitStreamsClosed(launched, closed);
        // Keep the running record (and therefore the core write lease) until
        // trusted work such as private-workspace writeback has also completed.
        await beforeExit?.(st);
        await handle.release().catch((e) => logger.warn("收尾失败", { processId, error: errText(e) }));
        try {
          const r = await submit(cmdIds.processExited(processId), {
            type: "process.exited",
            payload: { processId, exitCode: st.code, signal: st.signal, terminateReason: entry.terminateReason },
          });
          if (r.status !== "accepted") logger.warn("process.exited 被拒绝", { processId, message: r.message });
        } catch (e) {
          logger.error("提交 process.exited 失败", { processId, error: errText(e) });
        }
        entries.delete(processId);
        exited.resolve(st);
        settled.resolve();
      } catch (e) {
        // Never publish a successful lifecycle completion after a trusted
        // barrier failure. Retain the entry so cleanupLeftovers cannot silently
        // clear the running record; later terminate calls observe this error.
        logger.error("受管进程可信收尾失败，保留运行记录与占用", { processId, error: errText(e) });
        exited.reject(e);
        settled.reject(e);
      }
    })();

    let stdinClosed = false;
    return {
      processId,
      pid: handle.pid,
      write(data: string) {
        if (stdinClosed || entry.rootExited || launched.stdin.destroyed) return;
        launched.stdin.write(data);
      },
      closeStdin() {
        if (stdinClosed) return;
        stdinClosed = true;
        launched.stdin.end();
      },
      onStdout: (l) => out.add(l),
      onStderr: (l) => err.add(l),
      exited: exited.promise,
    };
  };

  const terminate = async (processId: string, reason: TerminateReason): Promise<void> => {
    const e = entries.get(processId);
    if (!e) {
      const r = remote();
      if (r?.has(processId)) await r.terminate(processId, reason);
      return;
    }
    if (!e.rootExited && e.terminateReason === null) e.terminateReason = reason;
    if (e.handle) await e.handle.ensureGone(false);
    await e.settled;
  };

  const terminateOwner = async (ownerKind: ProcessOwnerKind, ownerId: string, reason: TerminateReason): Promise<string[]> => {
    const targets = [...entries.values()].filter(
      (e) => (e.ownerKind === ownerKind && e.ownerId === ownerId) || (ownerKind === "agent" && e.ownerKind === "check_run" && e.agentId === ownerId),
    );
    const r = remote();
    const [, remoteIds] = await Promise.all([Promise.all(targets.map((e) => terminate(e.processId, reason))), r ? r.terminateOwner(ownerKind, ownerId, reason) : Promise.resolve([] as string[])]);
    return [...targets.filter((e) => e.started).map((e) => e.processId), ...remoteIds];
  };

  const cleanupLeftovers = async (records: ManagedProcess[]): Promise<string[]> => {
    const results = await Promise.all(
      records
        .filter((r) => r.status !== "exited" && !entries.has(r.id))
        .map(async (r) => {
          try {
            // 远端记录（4.10）：本机后端不碰；要等那台机器连上、助手报清理结果（4.4）才确认，记录照旧 running
            if (isRemoteRecord(r)) {
              const rm = remote();
              return rm !== null && (await rm.cleanupRecord(r)) ? r.id : null;
            }
            return (await backend.cleanupRecord(r)) ? r.id : null;
          } catch (e) {
            logger.error("清理残留进程失败", { processId: r.id, container: r.container, error: errText(e) });
            return null;
          }
        }),
    );
    try {
      await backend.cleanupOrphans();
    } catch (e) {
      logger.error("清理没有记录的容器失败", { error: errText(e) });
    }
    return results.filter((x): x is string => x !== null);
  };

  const runPlatform = async (file: string, args: string[], opts: RunPlatformOptions): Promise<PlatformRunResult> => {
    if (opts.signal?.aborted) throw new PlatformCommandError("aborted", "命令还没开始就被取消了");
    let argv: [string, ...string[]];
    let launched: Launched;
    try {
      argv = resolveArgv(file, args, opts.env, opts.cwd);
      launched = await backend.launch({ argv, cwd: opts.cwd, env: opts.env, target: { kind: "platform" } });
    } catch (e) {
      throw new PlatformCommandError("spawn_failed", errText(e));
    }
    const out: string[] = [];
    const err: string[] = [];
    launched.stdout.setEncoding("utf8");
    launched.stderr.setEncoding("utf8");
    launched.stdout.on("data", (c: string) => out.push(c));
    launched.stderr.on("data", (c: string) => err.push(c));
    launched.stdout.on("error", () => {});
    launched.stderr.on("error", () => {});
    launched.stdin.on("error", () => {});
    const exitP = waitExit(launched.child);
    const closed = new Promise<void>((r) => launched.child.once("close", () => r()));
    let handle: ContainerHandle;
    try {
      handle = await launched.ready;
    } catch (e) {
      throw new PlatformCommandError("spawn_failed", errText(e), out.join(""), err.join(""));
    }
    launched.stdin.end(opts.input ?? "");

    let stopped: "timeout" | "aborted" | null = null;
    const stop = (kind: "timeout" | "aborted") => {
      if (stopped) return;
      stopped = kind;
      handle.ensureGone(false).catch((e) => logger.warn("结束平台命令失败", { file, error: errText(e) }));
    };
    const timer = opts.timeoutMs !== undefined ? setTimeout(() => stop("timeout"), opts.timeoutMs) : null;
    const onAbort = () => stop("aborted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    let st: { code: number | null; signal: string | null };
    try {
      st = await exitP;
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
    await ensureGoneAfterExit(handle, { file });
    await waitStreamsClosed(launched, closed);
    await handle.release().catch(() => {});
    const stdout = out.join("");
    const stderr = err.join("");
    if (stopped === "timeout") throw new PlatformCommandError("timeout", `命令超时（${opts.timeoutMs} 毫秒）：${file}`, stdout, stderr);
    if (stopped === "aborted") throw new PlatformCommandError("aborted", `命令被取消：${file}`, stdout, stderr);
    return { code: st.code, stdout, stderr };
  };

  return {
    spawn,
    terminate,
    terminateOwner,
    cleanupLeftovers,
    runPlatform,
    cleanupPlatformContainer: () => backend.cleanupPlatform(),
    releaseInstance: async () => {
      await backend.releaseInstance?.();
    },
    strategy: () => backend.strategy(),
  };
}
