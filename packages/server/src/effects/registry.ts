// SPDX-License-Identifier: GPL-3.0-or-later
// 动作的执行函数（5.5）：把执行器的每种动作接到对应的模块上。
// 这里只做"按编号读实体 → 调用模块 → 返回结果"，判断都在决策函数里。
// 里程碑 7（m7-spec 3.2、6.2–6.5、4.6 第 5 条）：动作按工作区（项目）所在的机器接线：gitFor(m)、hostFor(m)、sandbox(m)。
// machineOf(ws) 是 工作区 → 项目 → machineId，项目找不到、机器记录不在都失败，绝不回落本机。
import {
  AGENT_HOLDS_WRITE_LOCK,
  selectChecks,
  type Agent,
  type CommandConfig,
  type CommandConfigKind,
  type EffectOf,
  type EffectResultOf,
  type Project,
  type Workspace,
} from "@opendots/contracts";
import { managedCheckpointProblem, managedSources, mergeProblem, orderRefScope, workspaceOrderProblem } from "@opendots/core";
import { verifyMergeSources } from "../git/merge.ts";
import { verifyOrderCheckouts } from "../git/worktree.ts";
import { agentStateDir, removeAgentStateDir } from "../agents/dirs.ts";
import { cleanHostEnvironment, HostEnvironmentError, prepareHostEnvironment, validateHostEnvironment, type RemoteHostEnvironments } from "../agents/host-environment.ts";
import type { AgentSupervisor } from "../agents/supervisor.ts";
import { dotEffectHandlers, type DotRuntimeManager } from "../dot/index.ts";
import {
  GitError,
  applyMerge,
  checkpointCommit,
  conflictCheck,
  createWorktree,
  prepareMerge,
  removeWorktree,
  scopeCheck,
  type Git,
} from "../git/index.ts";
import { createInfoRunHandler, type InfoEffectDeps } from "../info/index.ts";
import { MemoryRepoWriter } from "../memory/index.ts";
import type { Host } from "../host/api.ts";
import type { PlatformProcessManager } from "../process/index.ts";
import { MachineUnavailableError } from "../remote/errors.ts";
import { machineOfWorkspace, workspaceUnconfirmedProcesses } from "../remote/workspace-machine.ts";
import { EffectFatalError, type EffectHandlers, type Paths, type ReadStore } from "../types.ts";
import { coversChecks, pruneArtifacts, runChecks, runInit, runMergeCheck, type SandboxContext } from "../workspace/checks.ts";
import { agentTmpDir, removeDir, tmpName } from "../runtime/tmp.ts";
import { isPlatformWorktreeDirOn } from "../runtime/stale-locks.ts";
import { captureWorkflowArtifact } from "../workflows/artifacts.ts";

/** 跑沙箱命令时除了进程管理器、输出目录和中止信号以外的参数（denyRead、codex 的位置等）。 */
export type SandboxOptions = Omit<SandboxContext, "processes" | "outputsDir" | "signal">;

export interface EffectRegistryDeps {
  store: ReadStore;
  paths: Paths;
  /**
   * 这台机器的 Git（m7-spec 3.2、6.1；null 是本机）。服务器还没连上过时抛 MachineUnavailableError（4.8），绝不回落本机。
   */
  gitFor: (machineId: string | null) => Git;
  /** 这台机器的 Host（3.3），规则同 gitFor。 */
  hostFor: (machineId: string | null) => Host;
  processes: PlatformProcessManager;
  supervisor: AgentSupervisor;
  dots: DotRuntimeManager;
  /** 每次跑沙箱命令时按机器取（Windows 上要等沙箱实现选完，所以可以是异步的）。 */
  sandbox: (machineId: string | null) => SandboxOptions | Promise<SandboxOptions>;
  /**
   * 这台服务器这次连上以后，上一次留下的进程的清理和陈旧锁的处理（4.4、6.4）做完了没有。没做完时写索引的动作
   * （检查点、快进）推迟：不然会撞上上次连接留下、还没清的 index.lock。不给当做完了。
   */
  machineSettled?: (machineId: string) => boolean;
  /** 重新探测外部智能体并提交 system.status。 */
  probe: () => Promise<void>;
  /** Windows 上初始化 Codex 沙箱（D-164、D-165）；其他平台不会产生这个动作。 */
  windowsSandboxSetup?: (signal: AbortSignal) => Promise<EffectResultOf<"codex.windows_sandbox_setup">>;
  /** 信息搜集的运行器（m2-spec 第 4 节，D 块接上）。 */
  info?: InfoEffectDeps;
  /** 外部智能体条目的检测和安装（m4-spec 第 7 节，effects/runtimes.ts）。不给时这两个动作直接失败。 */
  runtimes?: Pick<EffectHandlers, "runtime.probe" | "runtime.install">;
  /**
   * 里程碑 7（m7-spec 12.2）：机器的动作（拿指纹、重新探测、连接和断开、装 SDK），由连接管理（S/remote/，C2 块）接上。
   * 不给的动作直接失败，原因记在机器上，绝不在本机做（装 SDK 归 A2 块，C2 只接了前两个）。
   */
  machines?: Partial<Pick<EffectHandlers, "machine.probe" | "machine.connect" | "machine.install_sdk" | "project.clone">>;
  /**
   * 里程碑 7（m7-spec 11.2）：服务器上的电脑任务环境的准备、核对、清理（助手的 hostEnv.*）。服务器上的电脑任务（Agent.machineId 不为 null）
   * 一律走它，绝不在本机的数据目录下建；不给时这类动作直接失败（config_mismatch）。
   */
  remoteHostEnv?: RemoteHostEnvironments;
  /** 记忆仓库（m3-spec 3.3）。不给时按 paths.memoryDir 新建一个；app.ts 传它和清除泄露共用的那个（按 scope 的锁要是同一把）。 */
  memory?: MemoryRepoWriter;
  /** 工作流权威产物入库前同样清除当前秘密和临时令牌。 */
  redactText?: (text: string) => string;
  approvalReview?: EffectHandlers["approval.review"];
}

function need<T>(v: T | null | undefined, what: string): T {
  if (v === null || v === undefined) throw new EffectFatalError("other", `${what}不存在`);
  return v;
}

/** git 的确定性失败（起点不存在、仓库不安全）重试也没用，直接失败；超时照常重试。 */
async function gitOp<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof GitError && e.kind !== "timeout") throw new EffectFatalError("git", e.message);
    throw e;
  }
}

export function createEffectHandlers(deps: EffectRegistryDeps): EffectHandlers {
  const { store, paths } = deps;
  const verifyCheckouts = async (git: Git, prj: Project, orderId: string | null, branches: string[]) => {
    const dotId = orderId ? store.get("workOrders", orderId)?.dotId ?? null : null;
    const excluded = store.find("workspaces", { projectId: prj.id })
      .filter(w => w.workOrderId && w.status !== "removed" && !w.path.startsWith("pending:") &&
        workspaceOrderProblem(store, w.id, orderId, dotId))
      .map(w => w.path);
    if (excluded.length) await gitOp(() => verifyOrderCheckouts(git.repo(prj.rootPath), branches, excluded));
  };
  const protectedCheckpoints = (m: import("@opendots/contracts").Merge) => {
    const sources = managedSources(store, m.projectId, m);
    if (sources.unresolved) throw new EffectFatalError("config_mismatch", "受管来源尚未核实");
    const scope = orderRefScope(store, m.projectId, m.workOrderId, [m.sourceBranch, m.targetBranch]);
    if (scope.problem) throw new EffectFatalError("config_mismatch", scope.problem);
    return scope.exact || m.approval || sources.names.size || sources.checkpoints.length ? sources.checkpoints : undefined;
  };
  const authorizeMerge = (m: import("@opendots/contracts").Merge) => {
    const current = need(store.get("merges", m.id), "合并 ");
    const problem = mergeProblem(store, current);
    if (problem || current.status !== m.status || current.mergeCommit !== m.mergeCommit)
      throw new EffectFatalError("config_mismatch", problem ?? "合并状态已改变");
  };
  const ws = (id: string): Workspace => need(store.get("workspaces", id), `工作区 ${id} `);
  const project = (id: string): Project => need(store.get("projects", id), `项目 ${id} `);
  /** 机器记录在（删了的机器上的动作直接失败，4.8）。 */
  const machineExists = (m: string | null): void => {
    if (m !== null && !store.get("machines", m)) throw new EffectFatalError("other", `服务器 ${m} 已经删了，这个动作没做`);
  };
  /** machineOf(ws)（3.2）。 */
  const machineOf = (w: Workspace): string | null => {
    let m: string | null;
    try {
      m = machineOfWorkspace(store, w);
    } catch (e) {
      throw new EffectFatalError("other", (e as Error).message);
    }
    machineExists(m);
    return m;
  };
  const machineOfProject = (prj: Project): string | null => {
    const m = prj.machineId ?? null;
    machineExists(m);
    return m;
  };
  const gitOn = (m: string | null): Git => deps.gitFor(m);
  const hostOn = (m: string | null): Host => deps.hostFor(m);
  const machineName = (m: string): string => store.get("machines", m)?.name ?? m;
  /** 服务器上写索引的动作：这次连上以后的清理和陈旧锁处理（4.4、6.4）还没做完时推迟。 */
  const awaitSettled = (m: string | null): void => {
    if (m === null || !deps.machineSettled || deps.machineSettled(m)) return;
    throw new MachineUnavailableError(m, `服务器 ${machineName(m)} 刚连上（或者现在连不上），上一次留下的进程和锁还没清完，清完再做`);
  };
  const configs = (projectId: string, kind: CommandConfigKind): CommandConfig[] =>
    store.find("commandConfigs", { projectId, kind, status: "approved" }, { orderBy: "createdAt" });
  const memory = deps.memory ?? new MemoryRepoWriter({ memoryDir: paths.memoryDir, store });
  // 私有临时目录（D-170）：本机是数据目录的 tmp/；服务器上的（6.6：`clients/<实例编号>/tmp/runs/`、走 host.fs）由 deps.sandbox(m) 给。
  // 输出照旧写本机的 outputs/checks/<runId>/（D-145），经通道流回来。
  const sandbox = async (m: string | null, signal: AbortSignal): Promise<SandboxContext> => ({
    ...(m === null ? { tmpRoot: paths.tmpDir } : {}),
    ...(await deps.sandbox(m)),
    processes: deps.processes,
    outputsDir: paths.outputsDir,
    signal,
  });
  /**
   * 服务器上的检查、初始化（6.6）：这次连上以后的清理还没做完、或者工作区里还有没确认结束的进程（断线时在跑的检查、Agent）时推迟，
   * 不算尝试次数；连上、确认清掉后执行器被叫醒，重新跑一次（检查随连接断了的也这样：记"连接断了，没跑完"，不算失败）。
   */
  const awaitRemoteRun = (m: string | null, workspaceId: string | null, what: string): void => {
    if (m === null) return;
    if (workspaceId !== null) {
      const left = workspaceUnconfirmedProcesses(store, m, workspaceId);
      if (left.length > 0) throw new MachineUnavailableError(m, `工作区在服务器 ${machineName(m)} 上还有 ${left.length} 个没确认结束的进程，等确认清掉后再${what}`);
    }
    awaitSettled(m);
  };
  // 同一机器编号可以重新确认成另一台服务器。旧队列和等待沙箱期间失效的收尾都不能在那里执行。
  const authorizeRemoteFinish = (
    agent: Agent, w: Workspace, body: EffectOf<"check_run.execute" | "scope_check.execute">, effectId: string,
  ): void => {
    if (!agent.workOrderId || (!w.machineId && !agent.machineId)) return;
    const order = need(store.get("workOrders", agent.workOrderId), "任务单");
    if (!order.managed) return;
    const current = need(store.get("agents", agent.id), "Agent");
    const f = current.finishing;
    const turn = f && store.get("agentTurns", f.turnId);
    if (current.workOrderId !== order.id || current.status !== "finishing" || f?.step !== 4 ||
        current.currentTurnId !== f.turnId || !turn || turn.agentId !== agent.id || turn.workOrderId !== order.id || turn.finishLost ||
        managedCheckpointProblem(store, agent.id, w.id))
      throw new EffectFatalError("config_mismatch", "受管任务收尾已失效，或原执行机和工作区已变化");
    if (body.type === "scope_check.execute") {
      if (f.scopeEffectId !== effectId || body.payload.turnId !== turn.id || turn.scope !== null)
        throw new EffectFatalError("config_mismatch", "改动范围检查已不属于当前收尾");
      awaitRemoteRun(w.machineId, w.id, "检查改动范围");
    } else {
      const run = store.get("checkRuns", body.payload.checkRunId);
      if (!run || run.kind !== "check" || run.status !== "running" || run.agentId !== agent.id || run.workspaceId !== w.id ||
          run.turnId !== turn.id || run.id !== f.checkRunId || run.id !== turn.checkRunId)
        throw new EffectFatalError("config_mismatch", "项目检查已不属于当前收尾");
    }
  };
  const environmentAgent = (agentId: string, environmentGeneration: number, states: readonly string[]) => {
    const a = need(store.get("agents", agentId), "Agent ");
    if (a.executionKind !== "host" || a.workspaceId !== null || !a.hostEnvironment || a.hostEnvironment.generation !== environmentGeneration || !states.includes(a.hostEnvironment.state)) throw new EffectFatalError("config_mismatch", "电脑任务工作环境代数或状态已变化，未执行旧效果");
    if (deps.supervisor.isLive(a.id) || store.find("processes", { status: "running" }).some((p) => (p.ownerKind === "agent" && p.ownerId === a.id) || p.agentId === a.id)) throw new EffectFatalError("config_mismatch", "电脑任务仍有存活进程，不能准备或清理工作环境");
    return a;
  };
  const hostOp = async <T>(fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); }
    catch (error) { if (error instanceof HostEnvironmentError) throw new EffectFatalError(error.kind === "missing" ? "environment_missing" : "config_mismatch", error.message); throw error; }
  };
  const remoteHostEnv = (): RemoteHostEnvironments => {
    if (!deps.remoteHostEnv) throw new EffectFatalError("config_mismatch", "平台没有接上服务器上的电脑任务环境");
    return deps.remoteHostEnv;
  };

  return {
    "approval.review": deps.approvalReview ?? (async () => ({ verdict: { decision: "deny", reason: "未接入独立审核器，拒绝本次请求" }, usage: null })),
    ...deps.supervisor.handlers(),
    ...dotEffectHandlers(deps.dots),
    "workflow.capture_artifact": async (e) => ({ artifact: await captureWorkflowArtifact({ store, paths, now: () => e.createdAt,
      workspaceState: async (cwd) => { const repo = deps.gitFor(null).repo(cwd); /* 本机：core 拒远端项目的工作流（m7-spec 1.2） */ return { head: await repo.head(), trackedDirty: (await repo.out(["status", "--porcelain=v1", "--untracked-files=no"])).trim().length > 0 }; },
      ...(deps.redactText ? { redactText: deps.redactText } : {}) }, e.body.payload) }),
    "agent.environment.prepare": async (e) => {
      const { agentId, environmentGeneration } = e.body.payload;
      const a = environmentAgent(agentId, environmentGeneration, ["preparing", "ready"]);
      const ready = a.hostEnvironment!.state === "ready";
      // 服务器上的电脑任务：经助手在服务器上准备、核对（m7-spec 11.2）；连不上抛 MachineUnavailableError，连上再做（4.8）
      const machineId = a.machineId ?? null;
      await hostOp(() =>
        machineId !== null
          ? ready ? remoteHostEnv().validate(machineId, agentId, environmentGeneration) : remoteHostEnv().prepare(machineId, agentId, environmentGeneration)
          : ready ? validateHostEnvironment(paths.dataDir, agentId, environmentGeneration) : prepareHostEnvironment(paths.dataDir, agentId, environmentGeneration),
      );
      environmentAgent(agentId, environmentGeneration, ["preparing", "ready"]);
      return { environmentGeneration };
    },
    "agent.environment.clean": async (e) => {
      const { agentId, environmentGeneration } = e.body.payload;
      const a = environmentAgent(agentId, environmentGeneration, ["cleaning"]);
      const machineId = a.machineId ?? null;
      await hostOp(() => (machineId !== null ? remoteHostEnv().clean(machineId, agentId, environmentGeneration) : cleanHostEnvironment(paths.dataDir, agentId, environmentGeneration)));
      environmentAgent(agentId, environmentGeneration, ["cleaning"]);
      return { environmentGeneration };
    },
    "info.run": createInfoRunHandler(deps.info),
    // 记忆仓库的提交和重建归 B 块（memory/repo.ts）；`dot.compact` 动作由 dotEffectHandlers 交给 DotRuntime（D 块，m3-spec 8.5）。
    "memory.commit": (e) => memory.commit(e.body.payload.scope), // B 块（m3-spec 3.3）：编号不对是确定性失败，磁盘满、权限照默认策略重试
    "memory.repo.rebuild": (e) => memory.rebuild(e.body.payload.scope), // B 块（m3-spec 3.7）
    // 外部智能体条目的检测和安装（m4-spec 第 7 节、13.1），实现在 effects/runtimes.ts。
    "runtime.probe": deps.runtimes?.["runtime.probe"] ?? (() => Promise.reject(new EffectFatalError("other", "没有接上条目的检测"))),
    "runtime.install": deps.runtimes?.["runtime.install"] ?? (() => Promise.reject(new EffectFatalError("other", "没有接上条目的安装"))),
    "machine.probe": deps.machines?.["machine.probe"] ?? (() => Promise.reject(new EffectFatalError("other", "没有接上服务器的连接管理"))),
    "machine.connect": deps.machines?.["machine.connect"] ?? (() => Promise.reject(new EffectFatalError("other", "没有接上服务器的连接管理"))),
    "machine.install_sdk": deps.machines?.["machine.install_sdk"] ?? (() => Promise.reject(new EffectFatalError("other", "没有接上服务器的连接管理"))),
    "project.clone": deps.machines?.["project.clone"] ?? (() => Promise.reject(new EffectFatalError("other", "没有接上服务器的连接管理"))),

    "process.terminate": async (e) => {
      const p = e.body.payload;
      if (p.ownerKind === "agent" && p.interruptTurnId) deps.supervisor.interruptNoWait(p.ownerId, p.interruptTurnId);
      if (p.ownerKind === "agent") deps.supervisor.forgetIf(p.ownerId, p.processId);
      if (p.processId) {
        await deps.processes.terminate(p.processId, p.reason);
        return { terminated: [p.processId] };
      }
      const terminated = await deps.processes.terminateOwner(p.ownerKind, p.ownerId, p.reason);
      // 归档的 Agent 不再用它的私有临时目录（D-170），外部智能体的状态目录（dsh 的 home、Claude 的配置目录）也一起删掉
      // （m4-spec 4.2、5.3，第 15 节第 16 条）。这期间被重新打开了的不删（新会话正在用）；删不掉的下次启动时再清理。
      const archived = p.ownerKind === "agent" ? store.get("agents", p.ownerId) : null;
      if (archived && p.reason === "archive" && archived.status === "archived" && !deps.supervisor.isLive(p.ownerId)) {
        const m = archived.machineId ?? null;
        if (m !== null) {
          // 服务器上的 Agent（4.4 末段）：私有临时目录由助手删（fs.removeManaged）；连不上就留给下次连上时的 fs.pruneTmp。
          // 服务器上没有状态目录（8.1），本机的也不碰。
          await (async () => {
            const host = hostOn(m);
            await host.fs.removeManaged(host.pathApi.join(host.dirs.tmp, "agents", tmpName(p.ownerId)));
          })().catch(() => {});
        } else {
          const dir = agentTmpDir(paths.tmpDir, process.platform, p.ownerId, "workspace_write");
          if (dir) await removeDir(dir).catch(() => {});
          await removeAgentStateDir(agentStateDir(paths.dataDir, p.ownerId)).catch(() => {});
        }
      }
      return { terminated };
    },

    "workspace.create_worktree": async (e) => {
      const w = ws(e.body.payload.workspaceId);
      const prj = project(w.projectId);
      const scope = orderRefScope(store, prj.id, w.workOrderId, [w.baseRef ?? prj.defaultBranch]);
      if (scope.problem) throw new EffectFatalError("config_mismatch", scope.problem);
      const m = machineOf(w);
      // 服务器上放 `clients/<实例编号>/worktrees/<项目>/<工作区>`（6.2，D-351），路径按 posix 算好
      const host = hostOn(m);
      const git = gitOn(m);
      await verifyCheckouts(git, prj, w.workOrderId, [w.baseRef ?? prj.defaultBranch]);
      return gitOp(() =>
        createWorktree({
          git,
          projectRoot: prj.rootPath,
          worktreesDir: host.dirs.worktrees,
          projectId: prj.id,
          workspaceId: w.id,
          workOrderId: w.workOrderId,
          shortName: w.shortName,
          baseRef: w.baseRef,
          exactBase: scope.exact,
          defaultBranch: prj.defaultBranch,
        }),
      );
    },

    "workspace.init": async (e, ctx) => {
      const w = ws(e.body.payload.workspaceId);
      const prj = project(w.projectId);
      const m = machineOf(w);
      awaitRemoteRun(m, w.id, "跑初始化");
      const r = await runInit({
        ...(await sandbox(m, ctx.signal)),
        git: gitOn(m),
        workspacePath: w.path,
        projectRoot: prj.rootPath,
        copyIgnored: prj.copyIgnoredFiles,
        configs: configs(prj.id, "init"),
        runId: e.body.payload.checkRunId,
        owner: { kind: "workspace", id: w.id },
      });
      // noSandbox：本机没有 Codex，初始化跳过了（m4-spec 第 10 节），核心据此在派活结果和简报里写明
      const out = { status: r.status, results: r.results, message: r.message, ...(r.noSandbox ? { noSandbox: true as const } : {}) };
      return out;
    },

    "workspace.remove": async (e) => {
      const w = ws(e.body.payload.workspaceId);
      if (w.kind === "worktree" && !w.path.startsWith("pending:")) {
        const prj = project(w.projectId);
        const m = machineOf(w);
        await gitOp(() => removeWorktree(gitOn(m), prj.rootPath, w.path));
      }
      return {};
    },

    "checkpoint.commit": async (e, ctx) => {
      const p = e.body.payload;
      const w = ws(p.workspaceId);
      const m = machineOf(w);
      if (m !== null) {
        // 4.6 第 5 条：工作区里还有没确认结束的进程记录（断线时在跑的、重连清理报了杀不掉或不知道的），别的进程可能还在写，
        // 不拍检查点：等重新连上、确认清掉（或者你放弃了这些进程，4.5）再拍。不算尝试次数（4.8）。
        const left = workspaceUnconfirmedProcesses(store, m, w.id);
        if (left.length > 0) {
          throw new MachineUnavailableError(m, `工作区在服务器 ${machineName(m)} 上还有 ${left.length} 个没确认结束的进程，等确认清掉后再拍检查点`);
        }
        awaitSettled(m);
      }
      if (m !== null || store.get("agents", p.agentId)?.machineId) {
        const problem = managedCheckpointProblem(store, p.agentId, p.workspaceId);
        if (problem) throw new EffectFatalError("config_mismatch", problem);
      }
      const git = gitOn(m);
      return gitOp(async () => {
        // 检查产物清单的维护（6.4、D-158）：已经删掉、加进 .gitignore 或被跟踪的，不再按产物排除。
        const kept = w.kind === "worktree" && w.artifacts.length > 0 ? await pruneArtifacts(git, w.path, w.artifacts) : [...w.artifacts];
        const r = await checkpointCommit({
          git,
          path: w.path,
          agentId: p.agentId,
          turnId: p.turnId,
          turnOrdinal: p.turnOrdinal,
          marker: p.marker,
          pendingTurnCommit: p.marker === "stop" ? store.get("agentTurns", p.turnId)?.pendingTurnCommit : undefined,
          artifacts: kept,
          maxNewFileMB: store.settings().workspace.maxNewFileMB,
          isPlatformWorktree: w.kind === "worktree",
          signal: ctx.signal,
        });
        return { ...r, artifactsRemoved: w.artifacts.filter((a) => !kept.includes(a)) };
      });
    },

    "check_run.execute": async (e, ctx) => {
      const p = e.body.payload;
      const w = ws(p.workspaceId);
      const m = machineOf(w);
      awaitRemoteRun(m, w.id, "跑项目检查");
      const agent = p.agentId ? store.get("agents", p.agentId) : null;
      const finishingAgent = p.kind === "check" && p.agentId && (m || agent?.machineId) ? need(agent, "Agent") : null;
      if (finishingAgent) authorizeRemoteFinish(finishingAgent, w, e.body, e.effectId);
      const context = await sandbox(m, ctx.signal);
      if (finishingAgent) authorizeRemoteFinish(finishingAgent, w, e.body, e.effectId);
      return runChecks({
        ...context,
        git: gitOn(m),
        workspacePath: w.path,
        // 和决策函数用同一个规则挑这个 Agent 交回汇报后要跑的（6.4）。
        configs: selectChecks(configs(w.projectId, "check"), { when: "after_report", preset: agent?.preset ?? "workspace_write" }),
        // 不比交回汇报的那个 Agent 宽（D-133）。
        preset: agent?.preset === "read_only" ? "read_only" : "workspace_write",
        network: false,
        checkRunId: p.checkRunId,
        agentId: p.agentId,
        ...(agent ? { generation: agent.generation } : {}),
        knownArtifacts: w.artifacts,
      });
    },

    "scope_check.execute": async (e) => {
      const p = e.body.payload;
      const w = ws(p.workspaceId);
      const agent = need(store.get("agents", p.agentId), `Agent ${p.agentId} `);
      authorizeRemoteFinish(agent, w, e.body, e.effectId);
      const git = gitOn(machineOf(w));
      return gitOp(() => scopeCheck({ git, path: w.path, startCommit: agent.startCommit, changeScope: agent.changeScope, artifacts: w.artifacts }));
    },

    "conflict_check.execute": async (e) => {
      const prj = project(e.body.payload.projectId);
      const branches = store
        .find("workspaces", { projectId: prj.id, kind: "worktree" })
        .filter((w) => w.status !== "removed" && w.status !== "removing" && w.branch)
        .map((w) => w.branch!);
      const git = gitOn(machineOfProject(prj));
      return gitOp(() => conflictCheck({ git, projectRoot: prj.rootPath, branches, targetBranch: prj.defaultBranch }));
    },

    "merge.prepare": async (e) => {
      const m = need(store.get("merges", e.body.payload.mergeId), "合并 ");
      const prj = project(m.projectId);
      const inProject = new Set(store.find("workspaces", { projectId: prj.id }).map((w) => w.id));
      // 检查通过过的文件树：Agent 的项目检查，以及这个项目之前通过的合并检查（6.6 第 2 步、D-152 第 2 点）。
      // 只算跑过、并且通过了现在每一条"合并前跑"的检查命令的（6.4：交回汇报后跑的可能只是其中一部分）。
      const mergeChecks = selectChecks(configs(prj.id, "check"), { when: "before_merge" });
      const passedTrees = m.approval ? [] : store
        .find("checkRuns", { status: "passed" })
        .filter((c) => c.tree && (c.kind === "merge_check" ? (c.mergeId ? store.get("merges", c.mergeId)?.projectId === prj.id : false) : c.kind === "check" && inProject.has(c.workspaceId)))
        .filter((c) => coversChecks(c, mergeChecks))
        .map((c) => c.tree!);
      const git = gitOn(machineOfProject(prj));
      authorizeMerge(m);
      await verifyCheckouts(git, prj, m.workOrderId, [m.sourceBranch, m.targetBranch]);
      authorizeMerge(m);
      return gitOp(() => prepareMerge({ git, projectRoot: prj.rootPath, source: m.sourceBranch, target: m.targetBranch,
        passedTrees, protectedCheckpoints: protectedCheckpoints(m), approved: m.approval && { ...m.approval, source: m.sourceBranch, authorize: () => authorizeMerge(m) } }));
    },

    "merge.check": async (e, ctx) => {
      const m = need(store.get("merges", e.body.payload.mergeId), "合并 ");
      const prj = project(m.projectId);
      const machine = machineOfProject(prj);
      awaitRemoteRun(machine, null, "跑合并检查");
      const host = hostOn(machine);
      const context = await sandbox(machine, ctx.signal);
      const git = gitOn(machine);
      if (m.approval) {
        const repo = git.repo(prj.rootPath);
        if (await repo.resolveCommit("refs/heads/" + m.sourceBranch) !== m.approval.sourceCommit ||
            await repo.resolveCommit("refs/heads/" + m.targetBranch) !== m.approval.targetCommit)
          throw new EffectFatalError("config_mismatch", "合并检查前分支已变化");
      }
      const protectedRefs = protectedCheckpoints(m);
      if (protectedRefs) await gitOp(() => verifyMergeSources(git.repo(prj.rootPath), m.sourceBranch, m.targetBranch, protectedRefs, m.mergeCommit, m.approval));
      await verifyCheckouts(git, prj, m.workOrderId, [m.sourceBranch, m.targetBranch]);
      authorizeMerge(m);
      return runMergeCheck({
        ...context,
        git,
        projectRoot: prj.rootPath,
        // 临时 worktree 放在那台机器的 worktree 目录里（服务器上按 posix，6.2）
        tempPath: host.pathApi.join(host.dirs.worktrees, prj.id, m.id),
        mergeCommit: need(m.mergeCommit, "合并提交 "),
        expectedTree: m.approval ? need(m.tree, "受管合并文件树 ") : undefined,
        copyIgnored: m.approval ? [] : prj.copyIgnoredFiles,
        initConfigs: configs(prj.id, "init"),
        checkConfigs: selectChecks(configs(prj.id, "check"), { when: "before_merge" }),
        checkRunId: need(m.checkRunId, "合并检查 "),
      });
    },

    "merge.apply": async (e) => {
      const m = need(store.get("merges", e.body.payload.mergeId), "合并 ");
      const prj = project(m.projectId);
      const machine = machineOfProject(prj);
      awaitSettled(machine);
      const git = gitOn(machine);
      const host = hostOn(machine);
      // 持有者按项目和路径一起找（6.5）：不同机器上的路径可能一样
      const holder = m.checkedOutAt ? store.find("workspaces", { projectId: prj.id, path: m.checkedOutAt }).find((w) => w.status !== "removed") : null;
      const isWriteLockFree = !holder
        || !store.find("agents", { workspaceId: holder.id, status: [...AGENT_HOLDS_WRITE_LOCK] }).some((a) => a.preset !== "read_only");
      const reconcileOnly = e.attemptCount > 1 || !!m.revokedAt;
      if (!m.approval || !reconcileOnly) {
        const protectedRefs = protectedCheckpoints(m);
        if (protectedRefs) await gitOp(() => verifyMergeSources(git.repo(prj.rootPath), m.sourceBranch, m.targetBranch, protectedRefs, m.mergeCommit, m.approval));
        await verifyCheckouts(git, prj, m.workOrderId, [m.sourceBranch, m.targetBranch]);
        authorizeMerge(m);
      }
      return gitOp(() =>
        applyMerge({
          approved: m.approval && { ...m.approval, source: m.sourceBranch, authorize: () => authorizeMerge(m),
            reconcileOnly },
          git,
          projectRoot: prj.rootPath,
          target: m.targetBranch,
          mergeCommit: need(m.mergeCommit, "合并提交 "),
          oldTarget: need(m.oldTarget, "目标分支的旧值 "),
          checkedOutAt: m.checkedOutAt,
          isWriteLockFree,
          isPlatformDir: (dir) => isPlatformWorktreeDirOn(host, dir),
        }),
      );
    },

    "codex.windows_sandbox_setup": async (_e, ctx) => {
      if (!deps.windowsSandboxSetup) return { readiness: null, message: "只有 Windows 上需要初始化 Codex 沙箱" };
      return deps.windowsSandboxSetup(ctx.signal);
    },

    "system.probe": async () => {
      await deps.probe();
      return {};
    },
  };
}
