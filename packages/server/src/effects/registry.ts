// SPDX-License-Identifier: GPL-3.0-or-later
// 动作的执行函数（5.5）：把执行器的每种动作接到对应的模块上。
// 这里只做"按编号读实体 → 调用模块 → 返回结果"，判断都在决策函数里。
import { join } from "node:path";
import {
  AGENT_HOLDS_WRITE_LOCK,
  selectChecks,
  type CommandConfig,
  type CommandConfigKind,
  type EffectResultOf,
  type Project,
  type Workspace,
} from "@opendots/contracts";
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
import type { PlatformProcessManager } from "../process/index.ts";
import { EffectFatalError, type EffectHandlers, type Paths, type ReadStore } from "../types.ts";
import { coversChecks, pruneArtifacts, runChecks, runInit, runMergeCheck, type SandboxContext } from "../workspace/checks.ts";
import { agentTmpDir, removeDir } from "../runtime/tmp.ts";
import { isPlatformWorktreeDir } from "../runtime/stale-locks.ts";
import { captureWorkflowArtifact } from "../workflows/artifacts.ts";

/** 跑沙箱命令时除了进程管理器、输出目录和中止信号以外的参数（denyRead、codex 的位置等）。 */
export type SandboxOptions = Omit<SandboxContext, "processes" | "outputsDir" | "signal">;

export interface EffectRegistryDeps {
  store: ReadStore;
  paths: Paths;
  git: Git;
  processes: PlatformProcessManager;
  supervisor: AgentSupervisor;
  dots: DotRuntimeManager;
  /** 每次跑沙箱命令时取（Windows 上要等沙箱实现选完，所以可以是异步的）。 */
  sandbox: () => SandboxOptions | Promise<SandboxOptions>;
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
  machines?: Partial<Pick<EffectHandlers, "machine.probe" | "machine.connect" | "machine.install_sdk">>;
  /**
   * 里程碑 7（m7-spec 11.2）：服务器上的电脑任务环境的准备、核对、清理（助手的 hostEnv.*）。服务器上的电脑任务（Agent.machineId 不为 null）
   * 一律走它，绝不在本机的数据目录下建；不给时这类动作直接失败（config_mismatch）。
   */
  remoteHostEnv?: RemoteHostEnvironments;
  /** 记忆仓库（m3-spec 3.3）。不给时按 paths.memoryDir 新建一个；app.ts 传它和清除泄露共用的那个（按 scope 的锁要是同一把）。 */
  memory?: MemoryRepoWriter;
  /** 工作流权威产物入库前同样清除当前秘密和临时令牌。 */
  redactText?: (text: string) => string;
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
  const { store, paths, git } = deps;
  const ws = (id: string): Workspace => need(store.get("workspaces", id), `工作区 ${id} `);
  const project = (id: string): Project => need(store.get("projects", id), `项目 ${id} `);
  const configs = (projectId: string, kind: CommandConfigKind): CommandConfig[] =>
    store.find("commandConfigs", { projectId, kind, status: "approved" }, { orderBy: "createdAt" });
  const memory = deps.memory ?? new MemoryRepoWriter({ memoryDir: paths.memoryDir, store });
  const sandbox = async (signal: AbortSignal): Promise<SandboxContext> => ({ ...(await deps.sandbox()), processes: deps.processes, outputsDir: paths.outputsDir, tmpRoot: paths.tmpDir, signal });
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
    ...deps.supervisor.handlers(),
    ...dotEffectHandlers(deps.dots),
    "workflow.capture_artifact": async (e) => ({ artifact: await captureWorkflowArtifact({ store, paths, now: () => e.createdAt,
      workspaceState: async (cwd) => { const repo = git.repo(cwd); return { head: await repo.head(), trackedDirty: (await repo.out(["status", "--porcelain=v1", "--untracked-files=no"])).trim().length > 0 }; },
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
      if (p.ownerKind === "agent" && p.reason === "archive" && store.get("agents", p.ownerId)?.status === "archived" && !deps.supervisor.isLive(p.ownerId)) {
        const dir = agentTmpDir(paths.tmpDir, process.platform, p.ownerId, "workspace_write");
        if (dir) await removeDir(dir).catch(() => {});
        await removeAgentStateDir(agentStateDir(paths.dataDir, p.ownerId)).catch(() => {});
      }
      return { terminated };
    },

    "workspace.create_worktree": async (e) => {
      const w = ws(e.body.payload.workspaceId);
      const prj = project(w.projectId);
      return gitOp(() =>
        createWorktree({
          git,
          projectRoot: prj.rootPath,
          worktreesDir: paths.worktreesDir,
          projectId: prj.id,
          workspaceId: w.id,
          workOrderId: w.workOrderId,
          shortName: w.shortName,
          baseRef: w.baseRef,
          defaultBranch: prj.defaultBranch,
        }),
      );
    },

    "workspace.init": async (e, ctx) => {
      const w = ws(e.body.payload.workspaceId);
      const prj = project(w.projectId);
      const r = await runInit({
        ...(await sandbox(ctx.signal)),
        git,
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
        await gitOp(() => removeWorktree(git, prj.rootPath, w.path));
      }
      return {};
    },

    "checkpoint.commit": async (e, ctx) => {
      const p = e.body.payload;
      const w = ws(p.workspaceId);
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
      const agent = p.agentId ? store.get("agents", p.agentId) : null;
      return runChecks({
        ...(await sandbox(ctx.signal)),
        git,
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
      return gitOp(() => scopeCheck({ git, path: w.path, startCommit: agent.startCommit, changeScope: agent.changeScope, artifacts: w.artifacts }));
    },

    "conflict_check.execute": async (e) => {
      const prj = project(e.body.payload.projectId);
      const branches = store
        .find("workspaces", { projectId: prj.id, kind: "worktree" })
        .filter((w) => w.status !== "removed" && w.status !== "removing" && w.branch)
        .map((w) => w.branch!);
      return gitOp(() => conflictCheck({ git, projectRoot: prj.rootPath, branches, targetBranch: prj.defaultBranch }));
    },

    "merge.prepare": async (e) => {
      const m = need(store.get("merges", e.body.payload.mergeId), "合并 ");
      const prj = project(m.projectId);
      const inProject = new Set(store.find("workspaces", { projectId: prj.id }).map((w) => w.id));
      // 检查通过过的文件树：Agent 的项目检查，以及这个项目之前通过的合并检查（6.6 第 2 步、D-152 第 2 点）。
      // 只算跑过、并且通过了现在每一条"合并前跑"的检查命令的（6.4：交回汇报后跑的可能只是其中一部分）。
      const mergeChecks = selectChecks(configs(prj.id, "check"), { when: "before_merge" });
      const passedTrees = store
        .find("checkRuns", { status: "passed" })
        .filter((c) => c.tree && (c.kind === "merge_check" ? (c.mergeId ? store.get("merges", c.mergeId)?.projectId === prj.id : false) : c.kind === "check" && inProject.has(c.workspaceId)))
        .filter((c) => coversChecks(c, mergeChecks))
        .map((c) => c.tree!);
      return gitOp(() => prepareMerge({ git, projectRoot: prj.rootPath, source: m.sourceBranch, target: m.targetBranch, passedTrees }));
    },

    "merge.check": async (e, ctx) => {
      const m = need(store.get("merges", e.body.payload.mergeId), "合并 ");
      const prj = project(m.projectId);
      return runMergeCheck({
        ...(await sandbox(ctx.signal)),
        git,
        projectRoot: prj.rootPath,
        tempPath: join(paths.worktreesDir, prj.id, m.id),
        mergeCommit: need(m.mergeCommit, "合并提交 "),
        copyIgnored: prj.copyIgnoredFiles,
        initConfigs: configs(prj.id, "init"),
        checkConfigs: selectChecks(configs(prj.id, "check"), { when: "before_merge" }),
        checkRunId: need(m.checkRunId, "合并检查 "),
      });
    },

    "merge.apply": async (e) => {
      const m = need(store.get("merges", e.body.payload.mergeId), "合并 ");
      const prj = project(m.projectId);
      const holder = m.checkedOutAt ? store.find("workspaces", { path: m.checkedOutAt }).find((w) => w.status !== "removed") : null;
      const isWriteLockFree = !holder
        || !store.find("agents", { workspaceId: holder.id, status: [...AGENT_HOLDS_WRITE_LOCK] }).some((a) => a.preset !== "read_only");
      return gitOp(() =>
        applyMerge({
          git,
          projectRoot: prj.rootPath,
          target: m.targetBranch,
          mergeCommit: need(m.mergeCommit, "合并提交 "),
          oldTarget: need(m.oldTarget, "目标分支的旧值 "),
          checkedOutAt: m.checkedOutAt,
          isWriteLockFree,
          isPlatformDir: (dir) => isPlatformWorktreeDir(paths.worktreesDir, dir),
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
