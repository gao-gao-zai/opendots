// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-A）：受管工具宿主生命周期控制器。
// 经 PlatformProcessManager 为每代会话登记并启动 builtin-toolhost，绑定单次批准、重校验沙箱计划，
// 并在初始化失败、cleanup_failed、异常退出或停止时确保等到整代进程树确认退出后再结束，绝不提前释放写锁/租约/占用。
import {
  requiresApproval,
  type Preset,
  type ToolHostConfig,
  type ToolName,
} from "@opendots/builtin-toolhost/protocol";
import { revalidateSandboxLaunch, type SandboxLaunch } from "@opendots/builtin-toolhost/sandbox";
import type {
  ManagedChild,
  ManagedExit,
  ProcessManager,
  RuntimeSandboxStatus,
  TerminateReason,
} from "@opendots/contracts";
import type { Logger } from "../process/api.ts";
import type { DenyReadEntry } from "../runtime/env.ts";
import type { Layout } from "../runtime/layout.ts";
import type { Paths } from "../types.ts";
import { ApprovalBinder, ApprovalError, type IssuedApproval } from "./approvals.ts";
import { ToolHostClient, ToolHostRpcError, type ToolHostClientState } from "./client.ts";
import {
  buildBuiltinEnv,
  collectProtectedPaths,
  ensureBuiltinAgentDirs,
  resolveToolHostEntry,
  type BuiltinAgentDirs,
} from "./env.ts";
import { prepareBuiltinLaunch, type PrepareBuiltinLaunchInput } from "./sandbox.ts";
import { launchWindowsManagedToolHost } from "./windows-sandbox.ts";

/** Windows 私有工作副本只在命令树已结束后回写；失败时停止本代并保留副本。 */
export interface ManagedToolHostHooks {
  policyDigest: string;
  afterTool(tool: ToolName, result: unknown): Promise<void>;
  cleanup(exit: ManagedExit, preserveWorkspace: boolean): Promise<void>;
}

export class BuiltinHostLaunchError extends Error {
  readonly code: "reapproval_required" | "unprobed_sandbox" | "init_failed" | "spawn_failed";
  readonly sandboxStatus?: RuntimeSandboxStatus;
  constructor(
    code: "reapproval_required" | "unprobed_sandbox" | "init_failed" | "spawn_failed",
    message: string,
    sandboxStatus?: RuntimeSandboxStatus,
  ) {
    super(message);
    this.name = "BuiltinHostLaunchError";
    this.code = code;
    this.sandboxStatus = sandboxStatus;
  }
}

export interface ManagedToolHostDeps {
  processes: ProcessManager;
  paths: Paths;
  home: string;
  hostEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodePath?: string;
  entryPath?: string;
  layout?: Pick<Layout, "installDir" | "appDir" | "nodeExe" | "builtinToolHost"> & Partial<Pick<Layout, "builtinSandboxExe" | "builtinSandboxBroker" | "builtinSandboxSdk" | "builtinSandboxSdkManifest">> | null;
  codexHome?: string | null;
  claudeConfigDirs?: readonly string[];
  extraDenyRead?: readonly DenyReadEntry[];
  extraDenyWrite?: readonly string[];
  /** Windows 上用于命令进程树隔离的 odjob.exe 路径提供器。 */
  odjobPath?: () => Promise<string>;
  bwrapPath?: string | null;
  firstExtraFd?: number;
  approvals?: ApprovalBinder;
  logger?: Logger;
  /** 测试注入点：替换 sandbox build/probe/revalidate。 */
  buildLaunch?: PrepareBuiltinLaunchInput["buildLaunch"];
  probeLaunch?: PrepareBuiltinLaunchInput["probeLaunch"];
  revalidateLaunch?: typeof revalidateSandboxLaunch;
}

export interface LaunchManagedToolHostInput {
  agentId: string;
  generation: number;
  root: string;
  /** 可选覆盖私有 tmpDir；不给时自动落到 `<paths.tmpDir>/agents/<tmpName(agentId)>`。 */
  tmpDir?: string | null;
  outputDir?: string;
  hostWorkRoot?: string;
  hostEnvironmentGeneration?: number;
  preset: Preset;
  network: boolean;
  /** 若调用方未获得无沙箱批准，必须传 false，禁止静默降级为无沙箱运行。 */
  allowUnconfinedFallback: boolean;
  commandTimeoutMs?: number;
  maxOutputBytes?: number;
  initializeTimeoutMs?: number;
  probeTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  exitGraceMs?: number;
  onCleanupFailed?: (err: ToolHostRpcError) => void;
  onProtocolError?: (err: ToolHostRpcError) => void;
  onStderr?: (chunk: string) => void;
}

export interface CallManagedToolOptions {
  /** 需要批准的工具调用必须传入平台签发且用户已批准的 approvalId。 */
  approvalId?: string;
  bootNonce?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class ManagedToolHost {
  readonly agentId: string;
  readonly generation: number;
  readonly preset: Preset;
  readonly network: boolean;
  readonly sandboxed: boolean;
  readonly effectiveNetwork: boolean;
  readonly sandboxStatus: RuntimeSandboxStatus;
  readonly fallbackReason: string | null;
  readonly dirs: BuiltinAgentDirs;
  readonly processId: string;
  readonly pid: number;
  readonly approvals: ApprovalBinder;

  readonly #processes: ProcessManager;
  readonly #child: ManagedChild;
  readonly #client: ToolHostClient;
  readonly #shutdownTimeoutMs: number;
  readonly #exitGraceMs: number;
  readonly #logger?: Logger;
  readonly #hooks?: ManagedToolHostHooks;
  readonly #completedExit: Promise<ManagedExit>;
  #toolBusy = false;
  #activeToolDone: Promise<void> | null = null;
  #preserveWorkspace = false;
  #exitCleanup: Promise<void> | null = null;
  #terminating: Promise<void> | null = null;
  #stopPromise: Promise<ManagedExit> | null = null;

  constructor(args: {
    agentId: string;
    generation: number;
    preset: Preset;
    network: boolean;
    sandboxed: boolean;
    effectiveNetwork: boolean;
    sandboxStatus: RuntimeSandboxStatus;
    fallbackReason: string | null;
    dirs: BuiltinAgentDirs;
    processes: ProcessManager;
    child: ManagedChild;
    client: ToolHostClient;
    approvals: ApprovalBinder;
    shutdownTimeoutMs: number;
    exitGraceMs: number;
    logger?: Logger;
    hooks?: ManagedToolHostHooks;
  }) {
    this.agentId = args.agentId;
    this.generation = args.generation;
    this.preset = args.preset;
    this.network = args.network;
    this.sandboxed = args.sandboxed;
    this.effectiveNetwork = args.effectiveNetwork;
    this.sandboxStatus = args.sandboxStatus;
    this.fallbackReason = args.fallbackReason;
    this.dirs = args.dirs;
    this.processId = args.child.processId;
    this.pid = args.child.pid;
    this.approvals = args.approvals;
    this.#processes = args.processes;
    this.#child = args.child;
    this.#client = args.client;
    this.#shutdownTimeoutMs = args.shutdownTimeoutMs;
    this.#exitGraceMs = args.exitGraceMs;
    this.#logger = args.logger;
    this.#hooks = args.hooks;

    // 整代宿主进程退出后自动作废该代剩余未消费批准，防止旧批准残留。
    this.#completedExit = this.#child.exited.then(async (exit) => {
      await this.beforeProcessExit(exit);
      return exit;
    });
    void this.#completedExit.catch((err: unknown) => this.#logger?.warn("内置沙箱清理失败", { error: String(err) }));
  }

  get state(): ToolHostClientState {
    return this.#client.state;
  }

  get cleanupFailed(): boolean {
    return this.#client.cleanupFailed;
  }

  /** 仅在 ProcessManager 确认整棵进程树（含后代）退出并提交 process.exited 后才会 resolve。 */
  get treeGone(): Promise<ManagedExit> {
    return this.#completedExit;
  }

  /** Trusted ProcessManager barrier: complete writeback before publishing process.exited. */
  beforeProcessExit(exit: ManagedExit): Promise<void> {
    this.#exitCleanup ??= (async () => {
      this.approvals.invalidateGeneration(this.agentId, this.generation);
      // Pending RPC cannot wait for child.exited: that promise is deliberately
      // held behind this barrier. The native tree and output are already gone.
      this.#client.confirmTransportExit(exit);
      await this.#activeToolDone;
      await this.#hooks?.cleanup(exit, this.#preserveWorkspace || this.#toolBusy || exit.code !== 0);
    })();
    return this.#exitCleanup;
  }

  /** 判断某次工具调用在当前档位与实际沙箱状态下是否需要平台单次批准。 */
  needsApproval(tool: ToolName): boolean {
    return requiresApproval({ preset: this.preset, sandboxed: this.sandboxed }, tool);
  }

  /** Hard file policy is checked before prompting, then checked again at execution. */
  async checkTool(tool: ToolName, args: Record<string, unknown>, opts: { signal?: AbortSignal } = {}): Promise<void> {
    if (this.#preserveWorkspace) throw new ToolHostRpcError(-32000, "host_failed", "上一项沙箱操作失败，当前代已停止接受工具调用并保留工作副本");
    if (this.#toolBusy) throw new ToolHostRpcError(-32000, "busy", "前一项工具调用或文件回写尚未结束");
    if (tool === "write" || tool === "edit" || tool === "patch") await this.#client.checkTool(tool, args, { signal: opts.signal, timeoutMs: 15_000 });
  }

  /** 为本次工具调用签发绑定当前 Agent、代际、档位、沙箱与参数的待批记录。 */
  issueApproval(tool: ToolName, args: Record<string, unknown>, opts?: { ttlMs?: number; approvalId?: string }): IssuedApproval {
    return this.approvals.issue(
      {
        agentId: this.agentId,
        generation: this.generation,
        tool,
        preset: this.preset,
        sandboxed: this.sandboxed,
        policyDigest: this.#hooks?.policyDigest,
        arguments: args,
      },
      opts,
    );
  }

  /**
   * 经私有 JSON-RPC 客户端调用工具。
   * 只有经过 ApprovalBinder.consume 原子校验通过后，平台才会向上游宿主下发外层 approved: true。
   */
  async callTool<T = unknown>(tool: ToolName, args: Record<string, unknown>, opts: CallManagedToolOptions = {}): Promise<T> {
    if (this.#preserveWorkspace) throw new ToolHostRpcError(-32000, "host_failed", "上一项沙箱操作失败，当前代已停止接受工具调用并保留工作副本");
    if (this.#hooks && this.#toolBusy) throw new ToolHostRpcError(-32000, "busy", "前一项沙箱工具调用或文件回写尚未结束");
    let approved = false;
    if (this.needsApproval(tool)) {
      if (!opts.approvalId) {
        throw new ApprovalError("not_approved", `工具 ${tool} 在当前权限下需要用户单次批准`);
      }
      this.approvals.consume({
        approvalId: opts.approvalId,
        bootNonce: opts.bootNonce,
        agentId: this.agentId,
        generation: this.generation,
        tool,
        preset: this.preset,
        sandboxed: this.sandboxed,
        policyDigest: this.#hooks?.policyDigest,
        arguments: args,
      });
      approved = true;
    }

    this.#toolBusy = true;
    let finishTool!: () => void;
    this.#activeToolDone = new Promise<void>(resolve => { finishTool = resolve; });
    try {
      const result = await this.#client.callTool<T>(tool, args, {
        approved,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
      });
      await this.#hooks?.afterTool(tool, result);
      return result;
    } catch (err) {
      // Ordinary read/list/grep denials cannot dirty a private working copy.
      // Mutating calls may have partially executed, so stop before another call can publish them.
      if (this.#hooks && (tool === "write" || tool === "edit" || tool === "patch" || tool === "run" || !(err instanceof ToolHostRpcError) || this.#client.state === "broken" || err.code === "cleanup_failed")) {
        this.#preserveWorkspace = true;
        this.approvals.invalidateGeneration(this.agentId, this.generation);
        // terminate waits for the pre-publish barrier, which in turn waits for
        // this call. Release activeToolDone in finally before awaiting it.
        void this.escalateTerminate("stop");
      }
      if (err instanceof ToolHostRpcError && err.code === "cleanup_failed") {
        this.escalateTerminate("stop");
      }
      throw err;
    } finally {
      this.#toolBusy = false;
      finishTool();
      this.#activeToolDone = null;
      if (this.#hooks && this.#terminating) await this.#terminating;
    }
  }

  /** 取消当前正在执行的活跃工具调用（若有）。 */
  async cancelActive(): Promise<{ cancelled: boolean }> {
    const activeId = this.#client.activeToolRequestId;
    if (activeId === null) return { cancelled: false };
    return this.#client.cancel(activeId);
  }

  /** 遇到 cleanup_failed 或协议破坏时立刻要求 ProcessManager 终止整代进程树，但不提前释放 treeGone。 */
  escalateTerminate(reason: TerminateReason): Promise<void> {
    this.approvals.invalidateGeneration(this.agentId, this.generation);
    if (!this.#terminating) {
      this.#terminating = this.#processes.terminate(this.processId, reason).catch((err) => {
        this.#logger?.warn("终止内置工具宿主进程失败", {
          agentId: this.agentId,
          processId: this.processId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return this.#terminating;
  }

  /**
   * 停止当前代工具宿主：先尝试取消活跃工具与优雅 shutdown；若超时、已损坏或 cleanup_failed 则升级为
   * ProcessManager.terminate，并始终等到 child.exited 确认整代进程树完全退出后才返回。
   */
  stop(reason: TerminateReason = "stop"): Promise<ManagedExit> {
    if (this.#stopPromise) return this.#stopPromise;
    this.#stopPromise = (async () => {
      this.approvals.invalidateGeneration(this.agentId, this.generation);
      let needForceKill = this.#client.cleanupFailed || this.#client.state === "broken";

      if (!needForceKill && this.#client.state !== "closed") {
        if (this.#client.activeToolRequestId !== null) {
          await this.cancelActive().catch(() => {});
        }
        try {
          await this.#client.shutdown({ timeoutMs: this.#shutdownTimeoutMs });
        } catch {
          needForceKill = true;
        }
      }

      if (!needForceKill) {
        const settled = await Promise.race([
          this.#child.exited.then(() => true),
          new Promise<false>((resolve) => setTimeout(() => resolve(false), this.#exitGraceMs)),
        ]);
        if (!settled) needForceKill = true;
      }

      if (needForceKill) {
        await this.escalateTerminate(reason);
      }

      return this.#completedExit;
    })();
    return this.#stopPromise;
  }
}

function assertSafeSandboxLaunch(launch: SandboxLaunch): void {
  if (launch.mode === "bwrap" && (!launch.sandboxed || launch.requiresProbe)) {
    throw new BuiltinHostLaunchError("unprobed_sandbox", "拒绝启动未经实际探测验证的 bwrap 候选计划");
  }
}

/**
 * 经 ProcessManager 登记并启动一代 builtin-toolhost，完成协议版本 1 的 initialize 握手。
 * 若任意步骤失败（含探测失败需重批、重校验失败、spawn 失败、initialize 超时或报错），保证不残留未清理的受管进程。
 */
export async function launchManagedToolHost(
  deps: ManagedToolHostDeps,
  input: LaunchManagedToolHostInput,
): Promise<ManagedToolHost> {
  const platform = deps.platform ?? process.platform;
  if (!!input.hostWorkRoot !== !!input.outputDir || (input.hostWorkRoot && ((platform !== "linux" && platform !== "win32") || input.allowUnconfinedFallback))) {
    throw new BuiltinHostLaunchError("unprobed_sandbox", "电脑任务需要已验证的系统沙箱和受管结果目录");
  }
  if (input.hostWorkRoot && platform === "win32") return launchWindowsManagedToolHost(deps, input);
  if (platform === "win32" && !deps.buildLaunch && !deps.probeLaunch) return launchWindowsManagedToolHost(deps, input);
  const hostEnv = deps.hostEnv ?? process.env;
  const nodePath = deps.nodePath ?? deps.layout?.nodeExe ?? process.execPath;
  const entryPath = resolveToolHostEntry({ layout: deps.layout, override: deps.entryPath });
  const approvals = deps.approvals ?? new ApprovalBinder();

  const dirs = await ensureBuiltinAgentDirs({
    root: input.root,
    tmpDir: input.tmpDir,
    outputDir: input.outputDir,
    paths: deps.paths,
    agentId: input.agentId,
  });

  const odjobPath = platform === "win32" && deps.odjobPath ? await deps.odjobPath() : undefined;

  const env = buildBuiltinEnv({
    hostEnv,
    platform,
    network: input.network,
    tmpDir: dirs.tmpDir,
    home: deps.home,
  });

  const protectedPaths = await collectProtectedPaths({
    paths: deps.paths,
    home: deps.home,
    codexHome: deps.codexHome,
    claudeConfigDirs: deps.claudeConfigDirs,
    env: hostEnv,
    platform,
    root: dirs.root,
    tmpDir: dirs.tmpDir,
    hostWorkRoot: input.hostWorkRoot,
    nodePath,
    entryPath,
    installDir: deps.layout?.installDir ?? null,
    appDir: deps.layout?.appDir ?? null,
    extraDenyRead: deps.extraDenyRead,
    extraDenyWrite: deps.extraDenyWrite,
    warn: (msg, meta) => deps.logger?.warn(msg, meta),
  });

  const sandboxConfig: ToolHostConfig = {
    root: dirs.root,
    tmpDir: dirs.tmpDir,
    outputDir: dirs.outputDir,
    ...(input.hostWorkRoot ? { hostWorkRoot: input.hostWorkRoot } : {}),
    preset: input.preset,
    network: input.network,
    sandboxed: false,
    denyRead: protectedPaths.sandboxDenyRead,
    denyWrite: protectedPaths.sandboxDenyWrite,
    env,
    commandTimeoutMs: input.commandTimeoutMs ?? 600_000,
    maxOutputBytes: input.maxOutputBytes ?? 8 * 1024 * 1024,
    ...(odjobPath ? { odjobPath } : {}),
  };

  const prepared = await prepareBuiltinLaunch({
    config: sandboxConfig,
    nodePath,
    entryPath,
    hostEnv,
    bwrapPath: deps.bwrapPath,
    platform,
    firstExtraFd: deps.firstExtraFd,
    probeTimeoutMs: input.probeTimeoutMs,
    allowUnconfinedFallback: input.allowUnconfinedFallback,
    buildLaunch: deps.buildLaunch,
    probeLaunch: deps.probeLaunch,
  });

  if (!prepared.ok) {
    throw new BuiltinHostLaunchError("reapproval_required", prepared.reason, prepared.sandboxStatus);
  }

  const { launch } = prepared;
  assertSafeSandboxLaunch(launch);

  const revalidate = deps.revalidateLaunch ?? revalidateSandboxLaunch;
  await revalidate(launch);

  let child: ManagedChild;
  try {
    child = await deps.processes.spawn({
      machine: { kind: "local" },
      owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId,
      generation: input.generation,
      command: launch.file,
      args: [...launch.args],
      cwd: launch.cwd,
      env: { ...launch.env },
      ...(launch.extraStdio.length > 0
        ? { extraEmptyPipes: { startFd: launch.firstExtraFd, count: launch.extraStdio.length } }
        : {}),
    });
  } catch (err) {
    throw new BuiltinHostLaunchError(
      "spawn_failed",
      `受管启动 builtin-toolhost 失败：${err instanceof Error ? err.message : String(err)}`,
      prepared.sandboxStatus,
    );
  }

  let hostRef: ManagedToolHost | null = null;
  const client = new ToolHostClient(child, {
    onCleanupFailed: (err) => {
      deps.logger?.error("builtin-toolhost 报告 cleanup_failed，升级为进程管理器清理", {
        agentId: input.agentId,
        processId: child.processId,
        error: err.message,
      });
      hostRef?.escalateTerminate("stop");
      input.onCleanupFailed?.(err);
    },
    onProtocolError: (err) => {
      deps.logger?.warn("builtin-toolhost 协议异常，终止当前代宿主进程", {
        agentId: input.agentId,
        processId: child.processId,
        error: err.message,
      });
      hostRef?.escalateTerminate("stop");
      input.onProtocolError?.(err);
    },
    onStderr: input.onStderr,
  });

  const initConfig: ToolHostConfig = {
    root: dirs.root,
    tmpDir: dirs.tmpDir,
    outputDir: dirs.outputDir,
    ...(input.hostWorkRoot ? { hostWorkRoot: input.hostWorkRoot } : {}),
    preset: input.preset,
    network: input.network,
    sandboxed: prepared.sandboxed,
    denyRead: protectedPaths.policyDenyRead,
    denyWrite: protectedPaths.policyDenyWrite,
    env: { ...launch.env },
    commandTimeoutMs: input.commandTimeoutMs ?? 600_000,
    maxOutputBytes: input.maxOutputBytes ?? 8 * 1024 * 1024,
    ...(odjobPath ? { odjobPath } : {}),
  };

  try {
    await client.initialize(initConfig, { timeoutMs: input.initializeTimeoutMs ?? 15_000 });
  } catch (err) {
    // initialize 失败必须立即经 ProcessManager 终止整棵进程树并等 exited，绝不遗留孤儿进程。
    await deps.processes.terminate(child.processId, "stop").catch(() => {});
    await child.exited.catch(() => {});
    throw new BuiltinHostLaunchError(
      "init_failed",
      `builtin-toolhost initialize 失败：${err instanceof Error ? err.message : String(err)}`,
      prepared.sandboxStatus,
    );
  }

  const host = new ManagedToolHost({
    agentId: input.agentId,
    generation: input.generation,
    preset: input.preset,
    network: input.network,
    sandboxed: prepared.sandboxed,
    effectiveNetwork: prepared.effectiveNetwork,
    sandboxStatus: prepared.sandboxStatus,
    fallbackReason: prepared.fallbackReason,
    dirs,
    processes: deps.processes,
    child,
    client,
    approvals,
    shutdownTimeoutMs: input.shutdownTimeoutMs ?? 10_000,
    exitGraceMs: input.exitGraceMs ?? 3_000,
    logger: deps.logger,
  });
  hostRef = host;
  return host;
}
