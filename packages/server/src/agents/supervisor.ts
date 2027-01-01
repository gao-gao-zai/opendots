// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 会话的管理（4.2、4.4、4.9）：执行 agent.* 动作，把适配器的事件转成 agent.event.ingest 命令。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CODEX_RUNTIME_ID,
  TurnPreflightError,
  AGENT_MCP_SERVER_NAME,
  ids,
  type Agent,
  type AgentEvent,
  type AgentPreset,
  type AgentSession,
  type DriverRegistry,
  type ManagedChild,
  type OpenSessionInput,
  type ProcessManager,
  type RuntimeKind,
  type SpawnSpec,
  type TerminateReason,
  type Workspace,
} from "@opendots/contracts";
import { repairScopeCurrent, managedAgentProblem, managedResponseProblem, noSandboxRiskCleared } from "@opendots/core";
import { isMachineUnavailableError, MachineUnavailableError } from "../remote/errors.ts";
import type { Logger } from "../runtime/basics.ts";
import { ensureDir, tmpName } from "../runtime/tmp.ts";
import { EffectFatalError, type ActivityTracker, type Clock, type CommandSink, type EffectHandlers, type OutputFeed, type Paths, type ReadStore } from "../types.ts";
import { ensureAgentStateDir } from "./dirs.ts";
import { HostEnvironmentError, validateHostEnvironment, type RemoteHostEnvironments } from "./host-environment.ts";
import { assertWorkflowAgentCurrent, workflowInputForAgent, workflowOperationForAgent } from "../workflows/artifacts.ts";

/**
 * 平台附加的开发者指令（4.7）。不用 baseInstructions，那会替换 Codex 内置的整段指令。
 * 不预设有 Dot（m2-spec 6.3）：你直接建的 Agent 也用这一份；它开线程时下发、恢复会话时重发（D-162），
 * 按归属切换的话交接前后就不一致了。M1 留下的 Agent 恢复会话时照样换成这一份。
 * 写的是新会话的汇报服务名 opendots_agent（m5-spec 5.10 第 1 点）；M5 之前开始的会话见 developerInstructionsFor。
 */
export const DEVELOPER_INSTRUCTIONS = [
  "你在 OpenDots 平台里工作，任务由安排你工作的人（Dot 或用户）交给你。",
  `每一轮工作结束前，必须调用 MCP 服务 ${AGENT_MCP_SERVER_NAME} 的工具 submit_report 交回汇报：状态（done / partial / blocked / failed）、做了什么、改动在哪里、遗留问题、需要别人决定的事。`,
  "不要自己执行 git commit、git merge、git push：平台会在每一轮结束后替你做检查点提交，合并也由平台做。",
  "只改和任务有关的文件。遇到需要别人决定的问题，可以提问，或者写进汇报的“需要别人决定的事”。",
].join("\n");

const REPORT_BY_REPLY = "每一轮工作结束前，必须按任务简报末尾写的格式，在最后一条回复里交回汇报（【汇报】开头）：状态、做了什么、改动在哪里、遗留问题、需要别人决定的事。";
const READ_CLAUDE_MD = "工作区里有 CLAUDE.md 的，开工前先读。";

/**
 * 按智能体的种类和能力给开发者指令（m4-spec 5.5、6.2）：Codex 的就是 DEVELOPER_INSTRUCTIONS，一字不改；
 * 不支持 MCP 的，汇报改成按格式写最后一条回复；Claude 不读配置文件，另加一句先读 CLAUDE.md。
 * serverName 是这个会话注入的汇报服务名（Agent.reportServerName，m5-spec 5.10 第 1 点）：新会话是 opendots_agent；
 * M5 之前开始的会话是 opendots，只把服务名换回去，指令和 M5 之前一字不差。
 * nodePath 是电脑任务说明里写的 Node：本机的是 OpenDots 自己的 process.execPath；服务器上的电脑任务换成服务器上选中的 Node（m7-spec 11.2）。
 * hostPlatform 是电脑任务跑在什么系统上：Windows 沙箱里 PowerShell/CIM 受限的那句提示只给 Windows（服务器都是 Linux）。
 */
export function developerInstructionsFor(
  kind: RuntimeKind,
  supportsMcp: boolean,
  serverName: string = AGENT_MCP_SERVER_NAME,
  executionKind: "workspace" | "host" = "workspace",
  nodePath: string = process.execPath,
  hostPlatform: string = process.platform,
): string {
  let base =
    serverName === AGENT_MCP_SERVER_NAME ? DEVELOPER_INSTRUCTIONS : DEVELOPER_INSTRUCTIONS.replace(`MCP 服务 ${AGENT_MCP_SERVER_NAME} 的`, `MCP 服务 ${serverName} 的`);
  if (executionKind === "host") base = base.replace("不要自己执行 git commit、git merge、git push：平台会在每一轮结束后替你做检查点提交，合并也由平台做。", "这是电脑任务，没有项目工作区；平台不会替你执行 Git 检查、提交或合并。只执行这次明确授权的任务，在汇报中说明实际权限、修改和结果文件位置。恢复后先核实上次结果未确认的系统操作，不能假定它们没有执行并重复操作。");
  if (executionKind === "host") {
    base += `\n平台附带 Node.js，可执行文件是 ${JSON.stringify(nodePath)}。查询文件系统容量可用内置 node:fs 的 statfsSync（总容量为 blocks*bsize，可用容量为 bavail*bsize）。`;
    base += hostPlatform === "win32" ? "Windows 沙箱中的 PowerShell/CIM 可能受限或返回空值，可改用这个只读方法；查询失败或空值不能当成零容量。" : "查询失败或空值不能当成零容量。";
  }
  if (kind === "codex" && supportsMcp) return base;
  const keepsReportTool = supportsMcp || kind === "builtin";
  const lines = base.split("\n").map((l) => (keepsReportTool || !l.includes("submit_report") ? l : REPORT_BY_REPLY));
  if (kind === "claude") lines.push(READ_CLAUDE_MD);
  return lines.join("\n");
}

/** 开会话失败的原因像是"程序不在了"或"版本不对"（m4-spec 7.1）：这时检测一次这个条目。 */
export function looksLikeMissingProgramOrVersion(e: unknown): boolean {
  const err = e as { code?: unknown; name?: unknown; message?: unknown } | null;
  if (err && (err.code === "ENOENT" || err.name === "CommandNotFoundError")) return true;
  const msg = err && typeof err.message === "string" ? err.message : String(e);
  return /ENOENT|not found|找不到|没有找到|version|版本|protocol|协议/i.test(msg);
}

/** 超过这个长度的命令输出存成文件，事件里只留最后一部分（D-145）。 */
const OUTPUT_INLINE_LIMIT = 8 * 1024;

// Codex 等待 turn/start 的 RPC 回执，内置助手提交后台任务后即返回。此期限只管启动，不限制模型运行时长。
const MANAGED_START_ACK_MS = 60_000;

interface Live {
  generation: number;
  environmentGeneration?: number;
  /** 这代进程用的驱动种类（Claude、ACP 的发过模型接口令牌）。 */
  kind: RuntimeKind;
  session: AgentSession;
  processId: string | null;
  sandboxMismatch: string | null;
  quarantined?: boolean;
}

export interface McpTokens {
  url(): string;
  /** machineId：本机的 Agent 为 null，服务器上的是它那台机器（m7-spec 5.3：令牌只在那台机器的转发上认）。 */
  issueToken(agentId: string, generation: number, machineId: string | null): string;
  revokeAgent(agentId: string): void;
}

/** 模型接口代理的令牌（m4-spec 9.2）：每代进程一个，绑定 Agent、代次和条目。 */
export interface ModelApiAccess {
  /** 外部智能体用的接口地址 http://127.0.0.1:<端口>/p/<条目>。 */
  baseUrl(runtimeId: string): string;
  issue(agentId: string, generation: number, runtimeId: string): string;
  revokeGeneration(agentId: string, generation: number): void;
  revokeAgent(agentId: string): void;
}

/** 开 Claude、ACP 的会话要的东西（m4-spec 4.2、5.3、9.2、9.3）。不给时开不了这两种的会话。 */
export interface ExternalAgentDeps {
  /** 智能体进程的环境变量白名单（runtime/env.ts 的 externalAgentEnv）。 */
  env: (input: { network: boolean; tmpDir: string | null }) => Record<string, string>;
  /** 私有临时目录（D-170），不用返回 null。 */
  tmpDir: (agentId: string) => string | null;
  /**
   * 按 Agent 分的状态目录 <数据目录>/agents/<名字>/，名字是 Agent 编号 sha256 的前 12 个十六进制字符（和核心的 stateDirName 一样）。
   * 只给 Agent.stateDir 不为空的用（ACP、用 API 密钥的 Claude；Codex 和订阅登录的 Claude 没有，m4-spec 4.2、5.3）。
   */
  stateDir: (agentId: string) => string;
  modelApi: ModelApiAccess;
  /** 从密钥库取真密钥，没有返回 null。只在条目关了代理时把它放进环境变量。 */
  secret: (name: string) => string | null;
  /** 开会话失败、像是程序不在了或版本不对（m4-spec 7.1）：检测一次这个条目。 */
  onOpenFailure?: (runtimeId: string, error: unknown) => void;
}

/** 服务器上的 Agent 的目录（m7-spec 3.2、3.4）：私有临时目录在服务器上的 clients/<实例编号>/tmp/agents/<名字>/，由助手建。 */
export interface RemoteAgentDirs {
  /** 私有临时目录（服务器上的路径）；不用返回 null。kind 是驱动种类：Codex 照 D-170 只给工作区可写的。 */
  agentTmpDir(machineId: string, agentId: string, kind: RuntimeKind, preset: AgentPreset): string | null;
  /** 经助手的 fs.mkdirp 建目录（只许在 clients/<实例编号>/ 下面，3.6）。连不上抛 MachineUnavailableError。 */
  mkdirp(machineId: string, dir: string): Promise<void>;
}

/**
 * 服务器上的 Agent 的拒绝读取清单、环境、汇报地址（m7-spec 8.4、9.1、5.4）：按服务器的事实和机器设置算，
 * 本机的 denyRead、agentEnv、mcp.url 一律不用（12.4 第 4 条）。连不上抛 MachineUnavailableError。
 */
export interface RemoteAgentAccess {
  /** 服务器上的拒绝读取清单（posix 路径；CODEX_HOME 下的 sqlite、clients/ 下别的实例经助手现列）。 */
  denyRead(machineId: string, runtimeId: string): Promise<string[]>;
  /** Codex 的 Agent 执行命令时补上的变量（shell_environment_policy.set）：联网的给机器设置里的代理。 */
  agentEnv(machineId: string, network: boolean): Record<string, string>;
  /**
   * Codex 的 Agent 执行命令时从 app-server 的环境里带过去的变量名（m7-spec 9.1）：联网的、机器设置里没填代理时是代理变量，
   * 值由助手在服务器上填（OpenSessionInput.inheritEnv）。不给按空的算。
   */
  agentInheritEnv?(machineId: string, network: boolean): string[];
  /** 汇报服务给这台机器上的 Agent 的地址：服务器上的 127.0.0.1:<转发端口>。 */
  mcpUrl(machineId: string): string;
  /**
   * 服务器上的 Claude 进程的环境里本机拼的那部分（m7-spec 8.2、8.4）：只用服务器的事实和机器设置，本机的 process.env、
   * 密钥库一个值都不带；要继承的（ANTHROPIC_*、代理）由驱动发名字、助手填值。不给时服务器上的 Claude 开不了会话。
   */
  externalEnv?(machineId: string, network: boolean): Record<string, string>;
}

export interface SupervisorDeps {
  planStartProblem?: (agent: Agent) => string | null;
  /** Local path to the optional guide. Never forward the controller's path to a remote machine. */
  configSkill?: string | undefined;
  /** 按条目取驱动（m4-spec 2.5）。 */
  drivers: DriverRegistry;
  /** Claude、ACP 的会话要的目录、环境变量和令牌。 */
  external?: ExternalAgentDeps;
  store: ReadStore;
  sink: CommandSink;
  clock: Clock;
  paths: Paths;
  output: OutputFeed;
  activity: ActivityTracker;
  mcp: McpTokens;
  processes: Pick<ProcessManager, "terminate">;
  /** 拒绝读取的路径（D-134、D-162）。 */
  denyRead: () => string[];
  /** Codex 的 Agent 执行命令时补上的变量：Windows 的系统变量每个都有，代理变量只给联网的（4.4、D-162、D-167）。 */
  agentEnv: (network: boolean) => Record<string, string>;
  /** Codex 的 Agent 的私有临时目录（D-170），不给或返回 null 就不用。打开会话前建好。 */
  agentTmpDir?: (agentId: string, preset: AgentPreset) => string | null;
  /**
   * 里程碑 7（m7-spec 3.2、8.1、8.4）：服务器上的 Agent（Agent.machineId 不为 null）的目录。本机的 ensureDir、
   * ensureAgentStateDir、agentTmpDir、external.tmpDir、external.stateDir 一律不用（12.4 第 4 条）。不给时服务器上的 Agent 开不了会话。
   */
  remoteDirs?: RemoteAgentDirs;
  /** 里程碑 7：服务器上的 Agent 的拒绝读取、环境、汇报地址。不给时服务器上的 Agent 开不了会话。 */
  remoteAgents?: RemoteAgentAccess;
  /**
   * 里程碑 7（m7-spec 11.2、3.2）：服务器上的电脑任务环境，经助手的 hostEnv.* 核对；本机的 validateHostEnvironment 一律不用
   * （12.4 第 4 条）。不给时服务器上的电脑任务开不了会话。
   */
  remoteHostEnv?: RemoteHostEnvironments;
  /** 另存成文件的长输出存盘前脱敏（D-134 第 4 点）。 */
  redactText?: (text: string) => string;
  /**
   * 工作区当前的 HEAD（m7-spec 7.3）：按工作区所在的机器取 Git。没有 HEAD 为 null；
   * 服务器连不上时抛 MachineUnavailableError（执行器把动作挪后，不当成"没有 HEAD"）。
   */
  headCommit: (ws: Workspace) => Promise<string | null>;
  /** 返工需与项目检查使用相同的干净目录判定，包括新增文件，排除已知检查产物。 */
  repairWorkspaceHead?: (ws: Workspace) => Promise<string | null>;
  /** 咨询阶段只能阅读已收尾的项目检查点。 */
  workflowWorkspaceState?: (cwd: string) => Promise<{ head: string | null; trackedDirty: boolean }>;
  logger?: Logger;
  /**
   * 会话的每个事件在转给核心之前先给它看一眼（同步）。花费记账用（proxy/spend.ts）：Codex 的花费来源和每次采样的 token
   * 只在驱动的事件里，不落盘（m5-spec 2.15）。出错只记日志。
   */
  onAgentEvent?: (agentId: string, generation: number, event: AgentEvent) => void;
}

/**
 * 包一层进程管理器，记下每个 Agent 每一代的 app-server 进程编号（适配器的会话接口里没有它）。
 * 构造适配器时传这个包装过的进程管理器。
 */
export class SpawnRecorder implements ProcessManager {
  private readonly inner: ProcessManager;
  private readonly last = new Map<string, string>();

  constructor(inner: ProcessManager) {
    this.inner = inner;
  }

  async spawn(spec: SpawnSpec): Promise<ManagedChild> {
    const child = await this.inner.spawn(spec);
    if (spec.owner.kind === "agent") this.last.set(`${spec.owner.id}:${spec.generation}`, child.processId);
    return child;
  }

  terminate(processId: string, reason: TerminateReason): Promise<void> {
    return this.inner.terminate(processId, reason);
  }

  take(agentId: string, generation: number): string | null {
    const k = `${agentId}:${generation}`;
    const id = this.last.get(k) ?? null;
    this.last.delete(k);
    return id;
  }
}

export class AgentSupervisor {
  private readonly deps: SupervisorDeps;
  private readonly recorder: SpawnRecorder;
  private readonly live = new Map<string, Live>();
  /**
   * 每个 Agent 每一代的事件按原生顺序一条接一条提交（第 15 节第 8 条）：长输出要先写文件，后面的事件不能抢在它前面入库。
   * 键是 `<Agent>:<代次>`，值是这一代最后一条事件的提交。
   */
  private readonly forwarding = new Map<string, Promise<void>>();

  constructor(deps: SupervisorDeps, recorder: SpawnRecorder) {
    this.deps = deps;
    this.recorder = recorder;
  }

  isLive(agentId: string): boolean {
    return this.live.has(agentId);
  }

  /** 已经收到的适配器事件都提交完（测试的 settle、平台退出前用）。 */
  async idle(): Promise<void> {
    while (this.forwarding.size > 0) await Promise.all(Array.from(this.forwarding.values()));
  }

  /** 排进这一代的提交队列：前一条提交完（成功或失败）再提交这一条。 */
  private enqueueForward(agentId: string, generation: number, ev: AgentEvent, seq: number): void {
    const key = `${agentId}:${generation}`;
    const next = (this.forwarding.get(key) ?? Promise.resolve())
      .then(() => this.forward(agentId, generation, ev, seq))
      .catch((e: unknown) => this.deps.logger?.warn(`事件入库失败：${agentId} #${seq} ${ev.type}：${e instanceof Error ? e.message : String(e)}`));
    this.forwarding.set(key, next);
    void next.then(() => {
      if (this.forwarding.get(key) === next) this.forwarding.delete(key);
    });
  }

  /** 停止、归档时：忘掉会话，作废这个 Agent 的 MCP 令牌和模型接口令牌（进程由 process.terminate 结束）。 */
  forget(agentId: string): void {
    this.live.delete(agentId);
    this.revokeAll(agentId);
  }

  private revokeAll(agentId: string): void {
    this.deps.mcp.revokeAgent(agentId);
    this.deps.external?.modelApi.revokeAgent(agentId);
  }

  /** 停止时先中断进行中的轮次：只发出去，不等它结束（4.5 第 2 步）。 */
  interruptNoWait(agentId: string, turnId: string): void {
    const l = this.live.get(agentId);
    if (!l) return;
    void l.session.interrupt({ turnId }).catch(() => {});
  }

  /**
   * process.terminate 之前：结束的是这个 Agent 的全部进程（processId 为空），或者正好是现在这个会话的进程时，忘掉会话。
   * 结束的是旧一代留下的进程时，不动现在的会话。
   */
  forgetIf(agentId: string, processId: string | null): void {
    const l = this.live.get(agentId);
    if (!l) {
      if (processId === null) this.revokeAll(agentId);
      return;
    }
    if (processId === null || processId === l.processId) {
      this.forget(agentId);
      void l.session.close().catch(() => {});
    }
  }

  private async agentAndCwd(agentId: string) {
    const a = this.deps.store.get("agents", agentId);
    if (!a) throw new EffectFatalError("other", `Agent ${agentId} 不存在`);
    if (a.executionKind === "host") {
      if (a.workspaceId !== null || !a.hostEnvironment || a.hostEnvironment.state !== "ready") throw new EffectFatalError("environment_missing", "电脑任务工作环境尚未准备就绪");
      const machineId = a.machineId ?? null;
      try {
        // 服务器上的电脑任务：经助手在服务器上核对（hostEnv.validate），连不上抛 MachineUnavailableError（m7-spec 11.2、3.2）
        const paths =
          machineId !== null
            ? await this.remoteHostEnv().validate(machineId, a.id, a.hostEnvironment.generation)
            : await validateHostEnvironment(this.deps.paths.dataDir, a.id, a.hostEnvironment.generation);
        return { a, cwd: paths.cwd, writeRoots: [paths.cwd, paths.outputDir, paths.tmpDir], hostTmpDir: paths.tmpDir, hostOutputDir: paths.outputDir, environmentGeneration: a.hostEnvironment.generation };
      } catch (error) {
        if (error instanceof HostEnvironmentError) throw new EffectFatalError(error.kind === "missing" ? "environment_missing" : "config_mismatch", error.message);
        throw error;
      }
    }
    if (!a.workspaceId) throw new EffectFatalError("other", "项目任务缺少工作区");
    const ws = this.deps.store.get("workspaces", a.workspaceId);
    if (!ws || ws.path.startsWith("pending:")) throw new EffectFatalError("other", "工作区还没建好");
    return { a, cwd: ws.path, writeRoots: undefined, hostTmpDir: undefined, hostOutputDir: undefined, environmentGeneration: undefined };
  }

  /**
   * 服务器上的 Codex 开会话前再核对一次沙箱（m7-spec 8.3，D-349；core 的派活、排队判断已经挡过，这里兜底：
   * 动作排着时重新连上、重新检测、探测结果变了，N1 复核第 1 条）：
   * - 还没探测完（每次连上、重新检测都清掉重新探测）：不开，当机器还没准备好（执行器挪后，探测完叫醒再试）；
   * - 用不了的只能用完全访问，别的档位不开会话；
   * - 完全访问、还没开始干活的：要你认过这条风险（批过写明风险的卡片，或者新建时就知道沙箱用不了），不然不开。
   */
  private requireRemoteCodexSandbox(machineId: string, a: Agent): void {
    const m = this.deps.store.get("machines", machineId);
    if (!m) return;
    const sb = m.facts?.sandbox ?? null;
    if (sb === null) throw new MachineUnavailableError(machineId, `服务器 ${m.name} 上 Codex 的沙箱还没探测完，探测完再开会话`);
    if (sb.state !== "unavailable") return;
    if (a.preset !== "full_access") {
      throw new EffectFatalError("config_mismatch", `服务器 ${m.name} 上 Codex 的沙箱用不了，这台机器上的 Codex 只能用"完全访问"`);
    }
    if (!a.briefSent && !noSandboxRiskCleared(this.deps.store, a)) {
      throw new EffectFatalError("config_mismatch", `服务器 ${m.name} 上 Codex 的沙箱用不了，这个完全访问的 Agent 还没有你批过的写明这条风险的派活卡片，没有启动`);
    }
  }

  private async open(agentId: string, generation: number, resume: string | null, sessionId?: string, initialHead?: string | null): Promise<Live> {
    const { a, cwd, writeRoots, hostTmpDir, hostOutputDir, environmentGeneration } = await this.agentAndCwd(agentId);
    if (a.generation !== generation) throw new EffectFatalError("config_mismatch", "Agent 进程代数已变化，未启动旧效果");
    this.rejectRemoteWorkflow(a);
    if (resume && environmentGeneration !== undefined && a.nativeThreadEnvironmentGeneration !== environmentGeneration) throw new EffectFatalError("no_session", "原生线程属于其他工作环境，请新开会话");
    if (environmentGeneration !== undefined) this.verifyHostCurrent(agentId, generation, environmentGeneration);
    const workflowInput = await workflowInputForAgent(this.deps.store, this.deps.paths, a, this.deps.clock.now());
    const workflow = workflowOperationForAgent(this.deps.store, a)?.workflow;
    const approvedPlan = a.workOrderId ? this.deps.store.get("workOrders", a.workOrderId)?.managed?.planApproval : undefined;
    const requiredLoginGeneration = workflow?.managedRevision
      ? workflow.runtimeSnapshot.find(s => s.runtimeId === a.runtimeId)?.loginGeneration : approvedPlan?.runtimeVersion.loginGeneration ?? undefined;
    if (workflow?.managedRevision && !requiredLoginGeneration)
      throw new EffectFatalError("config_mismatch", "受管分工缺少登录代次，请重新审批");
    await this.verifyWorkflowWorkspace(a, cwd);
    await this.verifyManagedStep(a, initialHead);
    const old = this.live.get(agentId);
    if (old && old.generation !== generation) {
      // 换代：旧会话不再接收事件。
      this.live.delete(agentId);
      await old.session.close().catch(() => {});
      if (old.processId) await this.deps.processes.terminate(old.processId, "stop").catch(() => {});
    } else if (old) {
      if (old.environmentGeneration !== environmentGeneration) throw new EffectFatalError("config_mismatch", "存活会话属于其他工作环境");
      return old;
    }
    const machineId = a.machineId ?? null;
    // 没写条目的老数据只会是本机的 Codex；服务器上的 Agent 一定带着它那台机器的条目（m7-spec 12.3）
    if (machineId !== null && !a.runtimeId) throw new EffectFatalError("config_mismatch", "服务器上的 Agent 没有写智能体条目");
    const runtimeId = a.runtimeId || CODEX_RUNTIME_ID;
    // 条目停用了照样给；不存在、不在这台机器上时抛 config_mismatch（m4-spec 2.5、m7-spec 12.3）
    const driver = this.deps.drivers.driverFor(runtimeId, machineId);
    const remote = machineId !== null ? this.remoteAccess() : null;
    if (machineId !== null && driver.kind === "codex") this.requireRemoteCodexSandbox(machineId, a);
    if (a.executionKind === "host") {
      const supports = driver.capabilities.execution;
      const writable = a.preset === "workspace_write" || (driver.kind === "builtin" && a.preset === "ask");
      const allowed = writable ? supports?.hostWorkspaceWrite : a.preset === "full_access" ? supports?.hostFullAccess : supports?.hostReadOnly;
      if (!allowed) throw new EffectFatalError("config_mismatch", "此驱动尚不支持这个权限档位的电脑任务");
    }
    // 联不联网一律看 effectiveNetwork（第 15 节第 5 条）：核心派活时算好，老数据重放时照 Codex 的规则补（完全访问为 true）。
    const network = a.effectiveNetwork;
    const extra = driver.kind === "codex" ? await this.codexInput(a, network) : await this.externalInput(a, runtimeId, generation, network);
    // 服务器上的：拒绝读取清单经助手现列，汇报地址是那台机器的转发端口（m7-spec 8.4、5.4）
    const denyRead = remote !== null && machineId !== null ? await remote.denyRead(machineId, runtimeId) : this.deps.denyRead();
    const mcpUrl = driver.kind === "builtin" ? "" : remote !== null && machineId !== null ? remote.mcpUrl(machineId) : this.deps.mcp.url();
    const token = driver.kind === "builtin" ? "" : this.deps.mcp.issueToken(agentId, generation, a.machineId);
    let session: AgentSession;
    let openedSession: AgentSession | null = null;
    try {
      session = await driver.openSession({
        ...(approvedPlan && { offlinePlan: true }),
        ...(requiredLoginGeneration && { requiredLoginGeneration,
          confirmManagedLaunch: () => approvedPlan ? this.verifyPlanLaunch(a)
            : assertWorkflowAgentCurrent(this.deps.store, a, this.deps.clock.now()) }),
        agentId,
        generation,
        cwd,
        ...(a.executionKind === "host" ? { executionKind: "host" as const, writeRoots } : {}),
        model: a.model,
        reasoningEffort: a.reasoningEffort,
        preset: a.preset,
        network: a.network,
        ...((driver.kind === "codex" || driver.kind === "claude") && this.deps.store.settings().approvalReview.enabled ? { nativeAutoReview: true } : {}),
        denyRead,
        developerInstructions: [
          developerInstructionsFor(
            driver.kind,
            a.capabilities?.reports.supportsMcp !== false,
            a.reportServerName,
            a.executionKind,
            a.executionKind === "host" && machineId !== null ? this.remoteHostEnv().nodePath(machineId) : undefined,
            // 服务器只支持 Linux；本机看 OpenDots 自己跑在什么系统上
            machineId !== null ? "linux" : undefined,
          ),
          machineId === null && driver.kind !== "builtin" && this.deps.configSkill
            ? "仅在用户要求修改 OpenDots 平台配置时，按需读取技能 " + JSON.stringify(this.deps.configSkill) + "。"
            : undefined,
          workflowInput?.instructions,
        ]
          .filter(Boolean)
          .join("\n\n"),
        // 汇报服务的名字（m5-spec 5.10 第 1 点）：新会话 opendots_agent，M5 之前开始的会话恢复时保留 opendots。
        // 内置轻量助手在平台内直接实现 submit_report，不开 HTTP MCP（D-357）。
        mcpServers: driver.kind === "builtin" ? [] : [{ name: a.reportServerName, url: mcpUrl, bearerToken: token }],
        resume: resume ? { nativeThreadId: resume } : null,
        ...extra,
        ...(hostTmpDir ? { tmpDir: hostTmpDir } : {}),
        ...(driver.kind === "builtin" && hostOutputDir ? { hostOutputDir } : {}),
        ...(driver.kind !== "codex" && !resume && sessionId ? { sessionId } : {}),
      });
      if (driver.kind === "codex" && !a.workflowId && a.model !== null && a.workOrderId &&
          this.deps.store.get("workOrders", a.workOrderId)?.managed && session.openedModel !== a.model) {
        // 未发送轮次。退订回执可能丢失，交给下方的进程管理器确认终止。
        void session.close().catch(() => {});
        throw new EffectFatalError("config_mismatch", "Codex 线程实际模型与本次受管派发不符，未启动轮次，请重新核对模型");
      }
      openedSession = session;
      if (environmentGeneration !== undefined) this.verifyHostCurrent(agentId, generation, environmentGeneration);
      await workflowInputForAgent(this.deps.store, this.deps.paths, a, this.deps.clock.now());
      await this.verifyWorkflowWorkspace(a, cwd);
      await this.verifyManagedStep(a);
    } catch (e) {
      await openedSession?.close().catch(() => {});
      const pid = this.recorder.take(agentId, generation);
      if (pid) await this.deps.processes.terminate(pid, "stop").catch(() => {});
      if (driver.kind !== "codex") {
        if (driver.kind !== "builtin") this.deps.external?.modelApi.revokeGeneration(agentId, generation);
        if (looksLikeMissingProgramOrVersion(e)) this.deps.external?.onOpenFailure?.(runtimeId, e);
      }
      throw e;
    }
    const entry: Live = { generation, environmentGeneration, kind: driver.kind, session, processId: this.recorder.take(agentId, generation), sandboxMismatch: null };
    this.live.set(agentId, entry);
    session.onEvent((ev, seq) => {
      if (entry.quarantined && ev.type !== "turn.terminal") return;
      if (ev.type === "session.updated" && ev.sandboxMatches === false) entry.sandboxMismatch = ev.message ?? "沙箱和预期不一致";
      // 条目结束了：流式输出留着的尾巴放出来（脱敏那一层，secrets/output-redact.ts）
      if (ev.type === "item.updated" && ev.item.status !== "in_progress") this.deps.output.endItem?.(agentId, ev.item.id);
      if (!entry.quarantined && this.deps.onAgentEvent) {
        try {
          this.deps.onAgentEvent(agentId, generation, ev);
        } catch (e) {
          this.deps.logger?.warn(`会话事件的旁听出错：${agentId} #${seq} ${ev.type}：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      this.enqueueForward(agentId, generation, ev, seq);
    });
    session.onOutput((delta) => {
      if (entry.quarantined) return;
      this.deps.activity.touch(agentId, this.deps.clock.nowMs());
      this.deps.output.publishOutput({ agentId, itemId: delta.itemId, chunk: delta.chunk, stream: delta.kind });
    });
    session.onExit(() => {
      const cur = this.live.get(agentId);
      if (cur === entry) this.live.delete(agentId);
      // 流式输出留着的尾巴放出来；新的一代已经起来了就不动（尾巴可能是它的）
      if (!cur || cur === entry) this.deps.output.endAgent?.(agentId);
      // 这代进程结束了：它的模型接口令牌作废（m4-spec 9.2 第 5 条）。
      if (entry.kind !== "codex" && entry.kind !== "builtin") this.deps.external?.modelApi.revokeGeneration(agentId, generation);
    });
    if (entry.sandboxMismatch) throw new EffectFatalError("config_mismatch", entry.sandboxMismatch);
    return entry;
  }

  /** Codex：和里程碑 3 一样，私有临时目录只给工作区可写的（D-170），环境变量只补系统变量和代理设置。 */
  private async codexInput(a: Agent, network: boolean): Promise<Pick<OpenSessionInput, "env" | "tmpDir" | "inheritEnv">> {
    const machineId = a.machineId ?? null;
    if (machineId !== null) {
      // 服务器上的电脑任务：私有临时目录就是环境里的 tmp/（open 里换上），不另建 tmp/agents/<名字>
      const tmpDir = a.executionKind === "host" ? null : await this.remoteTmpDir(a, machineId, "codex");
      const access = this.remoteAccess();
      // 9.1：没在机器设置里填代理时，代理变量的值只在服务器上（助手填进 app-server 的环境），命令照名字从那里带过去
      const inheritEnv = access.agentInheritEnv?.(machineId, network) ?? [];
      return { env: access.agentEnv(machineId, network), tmpDir, ...(inheritEnv.length > 0 ? { inheritEnv } : {}) };
    }
    const tmpDir = this.deps.agentTmpDir?.(a.id, a.preset) ?? null;
    if (tmpDir) await ensureDir(tmpDir);
    return { env: this.deps.agentEnv(network), tmpDir };
  }

  /**
   * 外部智能体（m4-spec 4.2、5.3、9.2、9.3）：建好私有临时目录和按 Agent 分的状态目录，环境变量从白名单拼；
   * 条目走代理时给这代进程发令牌，关了代理时才把真密钥按 launch.secretEnv 放进环境变量。
   */
  private async externalInput(
    a: Agent,
    runtimeId: string,
    generation: number,
    network: boolean,
  ): Promise<Pick<OpenSessionInput, "env" | "tmpDir" | "runtimeId" | "stateDir" | "modelApi">> {
    const ext = this.deps.external;
    if (!ext) throw new EffectFatalError("config_mismatch", "平台没有接上外部智能体");
    const rt = this.deps.store.get("agentRuntimes", runtimeId);
    if (!rt) throw new EffectFatalError("config_mismatch", `外部智能体条目 ${runtimeId} 不存在`);
    const machineId = a.machineId ?? null;
    const api = rt.modelApi;
    const antigravityAuth = rt.kind === "antigravity" ? rt.antigravity?.auth ?? "oauth" : null;
    if (antigravityAuth === "api_key" && api?.useProxy !== true) {
      throw new EffectFatalError("config_mismatch", "Antigravity API 密钥模式必须通过 OpenDots 本机代理");
    }
    let tmpDir: string | null;
    let stateDir: string | null;
    if (machineId !== null) {
      // 服务器上没有按 Agent 分的状态目录（m7-spec 8.1）：core 给了就是配置错了，不在本机或服务器上悄悄建
      if (a.stateDir !== null) throw new EffectFatalError("config_mismatch", "服务器上的 Agent 不用状态目录");
      const remote = this.remoteAccess();
      if (!remote.externalEnv) throw new EffectFatalError("config_mismatch", "平台没有接上服务器上的 Claude 的环境");
      tmpDir = await this.remoteTmpDir(a, machineId, rt.kind);
      // 服务器上的（8.2）：环境只按服务器算，不经 /p/（D-355），本机的密钥一个都不放（launch、modelApi 对远端条目一律为 null）
      return { env: remote.externalEnv(machineId, network), tmpDir, runtimeId, stateDir: null, modelApi: null };
    } else {
      tmpDir = ext.tmpDir(a.id);
      if (tmpDir) await ensureDir(tmpDir);
      // 核心决定要不要状态目录（Agent.stateDir）：订阅登录的 Claude 用条目自己的配置目录，没有
      stateDir = a.stateDir !== null ? ext.stateDir(a.id) : null;
      if (stateDir) await ensureAgentStateDir(stateDir);
    }
    if (rt.kind === "builtin") {
      if (machineId !== null) throw new EffectFatalError("config_mismatch", "内置轻量助手首版只支持本机，不能在服务器上运行");
      // 内置轻量助手在所有平台（含 Windows）都需要私有临时目录，不经模型代理（D-357、D-269）。
      tmpDir = ext.tmpDir(a.id) ?? join(this.deps.paths.tmpDir, "agents", tmpName(a.id));
      await ensureDir(tmpDir);
      stateDir = a.stateDir !== null ? ext.stateDir(a.id) : null;
      if (stateDir) await ensureAgentStateDir(stateDir);
      return { env: {}, tmpDir, runtimeId, stateDir, modelApi: null };
    }
    const env = ext.env({ network, tmpDir });
    const nativeAuth = (rt.kind === "claude" && rt.claude?.auth === "subscription") || antigravityAuth === "oauth";
    const secretName = (api?.secretName as string | null | undefined) || null;
    const reveal = (name: string | null, what: string): string => {
      const v = name ? ext.secret(name) : null;
      if (v === null || v === "") throw new EffectFatalError("auth", `外部智能体 ${rt.name} 还没有设置${what}的密钥`);
      return v;
    };
    let modelApi: { baseUrl: string; token: string } | null = null;
    if (api && api.useProxy && !nativeAuth) {
      // 先确认密钥在，免得智能体起来以后每个请求都 401。
      reveal(secretName, "模型接口");
      modelApi = { baseUrl: ext.modelApi.baseUrl(runtimeId), token: ext.modelApi.issue(a.id, generation, runtimeId) };
    } else if (!nativeAuth) {
      // 关了代理（m4-spec 9.2 末段，第 15 节第 1 条唯一的例外）：真密钥进智能体进程的环境变量。
      for (const [name, ref] of Object.entries(rt.launch?.secretEnv ?? {})) env[name] = reveal(ref, ` ${name} `);
      if (rt.kind === "claude" && api) {
        env.ANTHROPIC_API_KEY = reveal(secretName, "模型接口");
        env.ANTHROPIC_BASE_URL = api.upstreamUrl;
      }
    }
    return { env, tmpDir, runtimeId, stateDir, modelApi };
  }

  private remoteHostEnv(): RemoteHostEnvironments {
    const r = this.deps.remoteHostEnv;
    if (!r) throw new EffectFatalError("config_mismatch", "平台没有接上服务器上的电脑任务环境，开不了服务器上的电脑任务");
    return r;
  }

  private remoteAccess(): RemoteAgentAccess {
    const r = this.deps.remoteAgents;
    if (!r) throw new EffectFatalError("config_mismatch", "平台没有接上服务器上的 Agent，开不了服务器上的 Agent");
    return r;
  }

  /** 服务器上的 Agent 的私有临时目录（m7-spec 3.2）：路径按服务器算，由助手建；本机的 fs 一律不碰。 */
  private async remoteTmpDir(a: Agent, machineId: string, kind: RuntimeKind): Promise<string | null> {
    const dirs = this.deps.remoteDirs;
    if (!dirs) throw new EffectFatalError("config_mismatch", "平台没有接上服务器上的目录，开不了服务器上的 Agent");
    const dir = dirs.agentTmpDir(machineId, a.id, kind, a.preset);
    if (dir !== null) await dirs.mkdirp(machineId, dir);
    return dir;
  }

  /** 适配器事件 → agent.event.ingest（命令编号带代次和序号，重复提交会去重，5.2）。 */
  private async forward(agentId: string, generation: number, ev: AgentEvent, seq: number): Promise<void> {
    this.deps.activity.touch(agentId, this.deps.clock.nowMs());
    let event = ev;
    if (ev.type === "item.updated") {
      // 驱动给的 outputFile 丢掉，不拿来读（m7-spec 7.4：远端的可能是服务器上的路径）；只认平台自己存的文件
      const { outputFile: _drop, ...item } = ev.item;
      event = { ...ev, item };
      if (item.output && item.output.length > OUTPUT_INLINE_LIMIT) {
        event = { ...ev, item: { ...item, ...(await this.spillOutput(agentId, item.id, item.output)) } };
      }
    }
    const now = this.deps.clock.now();
    const outcome = await this.deps.sink.submit({
      commandId: ids.ingest(agentId, generation, seq),
      actor: "adapter",
      issuedAt: now,
      body: { type: "agent.event.ingest", payload: { agentId, generation, seq, at: now, event } },
    });
    if (outcome.status === "rejected") this.deps.logger?.warn(`事件入库被拒绝：${agentId} #${seq} ${ev.type}：${outcome.message}`);
  }

  private async spillOutput(agentId: string, itemId: string, output: string): Promise<{ output: string; outputFile: string }> {
    const dir = join(this.deps.paths.outputsDir, agentId.replace(/[^\w.-]/g, "_"));
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${itemId.replace(/[^\w.-]/g, "_")}.log`);
    const clean = this.deps.redactText ? this.deps.redactText(output) : output;
    await writeFile(file, clean, "utf8");
    return { output: clean.slice(-OUTPUT_INLINE_LIMIT), outputFile: file };
  }

  private need(agentId: string): Live {
    const l = this.live.get(agentId);
    if (!l) throw new EffectFatalError("no_session", "Agent 进程不在");
    if (l.environmentGeneration !== undefined) {
      this.verifyHostCurrent(agentId, l.generation, l.environmentGeneration);
    }
    return l;
  }

  private verifyHostCurrent(agentId: string, generation: number, environmentGeneration: number): void {
    const a = this.deps.store.get("agents", agentId);
    if (!a || a.executionKind !== "host" || a.generation !== generation || a.hostEnvironment?.generation !== environmentGeneration || a.hostEnvironment.state !== "ready" || ["stopping", "stopped", "archived"].includes(a.status)) throw new EffectFatalError("config_mismatch", "电脑任务工作环境已变化或已经停止，未发送旧会话消息");
  }

  private async headOf(agentId: string): Promise<string | null> {
    // 电脑任务没有 Git：不用为它核对环境（服务器上的还要经助手，连不上就白白报错）
    if (this.deps.store.get("agents", agentId)?.executionKind === "host") return null;
    const { a } = await this.agentAndCwd(agentId);
    if (a.executionKind === "host" || !a.workspaceId) return null;
    const ws = this.deps.store.get("workspaces", a.workspaceId);
    if (!ws) return null;
    // 机器连不上照样抛（m7-spec 7.3）：远端漏改会让 startCommit 悄悄变空
    return this.deps.headCommit(ws).catch((e: unknown) => {
      if (isMachineUnavailableError(e)) throw e;
      return null;
    });
  }

  private async verifyRepair(agentId: string, turnId: string, live: Live) {
    const { store, clock } = this.deps;
    const a = store.get("agents", agentId);
    const order = a?.workOrderId ? store.get("workOrders", a.workOrderId) : null;
    const permit = order?.managed?.repair;
    if (permit?.state !== "used" || permit.retryTurn !== turnId)
      throw new EffectFatalError("config_mismatch", "本次返工授权已失效");
    const ws = a?.workspaceId ? store.get("workspaces", a.workspaceId) : null;
    const head = ws && await this.deps.repairWorkspaceHead?.(ws).catch(() => null);
    const current = store.get("agents", agentId);
    const w = order && store.get("workOrders", order.id);
    if (!head || head !== permit.head || !ws || store.get("workspaces", ws.id)?.path !== ws.path ||
        !w || w.managed?.repair?.retryTurn !== turnId || !current || this.live.get(agentId) !== live ||
        current.currentTurnId !== turnId || current.status !== "running" || current.generation !== permit.generation ||
        live.generation !== current.generation || !current.sessionLoaded || !repairScopeCurrent(store, w, current, permit, clock.now()) ||
        managedAgentProblem(store, current, clock.now()))
      throw new EffectFatalError("config_mismatch", "返工前提交、授权、会话或费用发生变化，未自动重试");
  }

  private verifyPlanLaunch(a: Agent) {
    const current = this.deps.store.get("agents", a.id);
    const managed = current?.workOrderId && this.deps.store.get("workOrders", current.workOrderId)?.managed;
    if (!current || current.generation !== a.generation || !managed || !managed.planApproval ||
        !this.deps.planStartProblem || !["running", "starting"].includes(current.status))
      throw new EffectFatalError("plan_not_sent", "原批准已不适用，未发出检查。");
    const problem = managedAgentProblem(this.deps.store, current, this.deps.clock.now()) ??
      this.deps.planStartProblem(current);
    if (problem) throw new EffectFatalError("plan_not_sent", problem);
  }

  private async verifyManagedStep(a: Agent, initialHead?: string | null): Promise<void> {
    const order = a.workOrderId ? this.deps.store.get("workOrders", a.workOrderId) : null;
    if (order?.managed?.planApproval) this.verifyPlanLaunch(a);
    if (!order?.managed || !order.plan.length) return;
    const expected = order.managed.verifiedHead;
    const head = expected && initialHead === undefined ? await this.headOf(a.id) : initialHead;
    // The session may have opened while the user paused the order or changed the checkout.
    const current = this.deps.store.get("agents", a.id);
    const latest = this.deps.store.get("workOrders", order.id)?.managed;
    if (!current || current.generation !== a.generation || current.workOrderId !== order.id ||
        latest?.revision !== order.managed.revision || latest.verifiedHead !== expected ||
        (expected && head !== expected))
      throw new EffectFatalError("config_mismatch", "工作区提交或执行步骤已变化，未发送本次任务");
    const problem = managedAgentProblem(this.deps.store, current, this.deps.clock.now());
    if (problem) throw new EffectFatalError("config_mismatch", problem);
  }

  private async workflowText(agentId: string, text: string): Promise<string> {
    const a = this.deps.store.get("agents", agentId);
    if (!a) throw new EffectFatalError("no_session", "Agent 进程不在");
    this.rejectRemoteWorkflow(a);
    const input = await workflowInputForAgent(this.deps.store, this.deps.paths, a, this.deps.clock.now());
    if (a.workspaceId) {
      const workspace = this.deps.store.get("workspaces", a.workspaceId);
      if (workspace) await this.verifyWorkflowWorkspace(a, workspace.path);
    }
    await this.verifyManagedStep(a);
    return input ? `${input.instructions}\n\n${text}` : text;
  }

  /**
   * 里程碑 7（m7-spec 1.2，第 20 节第 4 题）：工作流这一版不用在服务器上的项目上（每一步的 git 和文件操作都按本机做）。
   * core 已经拒绝远端的 workflow.propose、workflow.advance；带着 workflowId 的远端 Agent 开会话、发消息时这里兜底。
   */
  private rejectRemoteWorkflow(a: Agent): void {
    if (!a.workflowId) return;
    const ws = a.workspaceId ? this.deps.store.get("workspaces", a.workspaceId) : null;
    const project = ws ? this.deps.store.get("projects", ws.projectId) : null;
    if (a.machineId != null || ws?.machineId != null || project?.machineId != null) {
      throw new EffectFatalError("config_mismatch", "工作流这一版还不能用在服务器上的项目上");
    }
  }

  private async verifyWorkflowWorkspace(agent: Agent, cwd: string): Promise<void> {
    const bound = workflowOperationForAgent(this.deps.store, agent);
    if (!bound || (bound.operation.kind !== "consultation" && !(bound.workflow.managedRevision && bound.operation.kind !== "design"))) return;
    if (!bound.operation.baseCommit || !this.deps.workflowWorkspaceState) throw new EffectFatalError("config_mismatch", "工作流阶段缺少可核对的项目检查点");
    const current = await this.deps.workflowWorkspaceState(cwd);
    if (current.trackedDirty || current.head !== bound.operation.baseCommit) throw new EffectFatalError("config_mismatch", "工作流阶段的项目检查点已变化，未发送旧版本问题");
  }

  /** 原生调用发出后未确认结果，不能让通用 Effect 重试再开一个付费轮次。准备/验证须在调用本方法前完成。 */
  private async workflowNativeCall<T>(agentId: string, send: (signal?: AbortSignal) => Promise<T>, start?: Live, attempt?: { effectId: string; turnId: string; signal?: AbortSignal }): Promise<T> {
    const agent = this.deps.store.get("agents", agentId);
    const managed = start && agent?.workOrderId && this.deps.store.get("workOrders", agent.workOrderId)?.managed;
    if (managed && managed.planApproval && agent) this.verifyPlanLaunch(agent);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const deadlineAbort = new AbortController();
    const nativeSignal = attempt?.signal ? AbortSignal.any([attempt.signal, deadlineAbort.signal]) : deadlineAbort.signal;
    try {
      if (!managed) return await send();
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { expired = true; deadlineAbort.abort(); reject(new Error("受管轮次启动回执超时")); }, MANAGED_START_ACK_MS);
      });
      const expiresAt = new Date(this.deps.clock.nowMs() + MANAGED_START_ACK_MS).toISOString();
      const started = Date.now();
      let retries = 0;
      const waiting = async (wait: { attempt: number; nextAttemptAt: string; expiresAt: string } | null) => {
        if (!attempt || !agent?.workOrderId) throw new EffectFatalError("managed_not_sent", "缺少原尝试，未发送且不自动继续");
        const result = await this.deps.sink.submit({
          commandId: "cmd:managed-wait:" + attempt.effectId + ":" + retries + ":" + (wait ? "waiting" : "clear"),
          actor: "runtime", issuedAt: this.deps.clock.now(),
          body: { type: "work_order.control", payload: { workOrderId: agent.workOrderId,
            revision: managed.revision, action: "record_recovery_wait", turnId: attempt.turnId,
            effectId: attempt.effectId, wait: wait && { ...wait, turnId: attempt.turnId, effectId: attempt.effectId } } },
        });
        if (result.status === "rejected") throw new EffectFatalError("managed_not_sent", "原尝试已停止或授权已变化，未继续发送");
      };
      const run = async (): Promise<T> => {
        while (true) {
          if (expired) throw new EffectFatalError("workflow_outcome_unknown", "原尝试等待期限已到，不再发送");
          if (attempt?.signal?.aborted) throw new EffectFatalError("managed_not_sent", "等待已停止，未再次发送");
          try { return await send(nativeSignal); }
          catch (error) {
            // Only an adapter assertion made before native turn/start is eligible. No message matching.
            if (!(error instanceof TurnPreflightError) || !error.retry || !start) throw error;
            const remaining = MANAGED_START_ACK_MS - (Date.now() - started);
            const requested = error.retry.retryAfterMs ?? 1000 * 2 ** retries;
            const delay = Number.isFinite(requested) ? Math.max(1, requested) : MANAGED_START_ACK_MS;
            if (retries >= 2 || delay >= remaining) throw new EffectFatalError("managed_not_sent", "明确未发的临时失败已达到等待上限，请核实原尝试");
            retries++;
            await waiting({ attempt: retries, nextAttemptAt: new Date(this.deps.clock.nowMs() + delay).toISOString(), expiresAt });
            await new Promise<void>((resolve, reject) => {
              const stopped = () => { clearTimeout(timer); attempt?.signal?.removeEventListener("abort", stopped); reject(new EffectFatalError("managed_not_sent", "等待已停止，未再次发送")); };
              const timer = setTimeout(() => { attempt?.signal?.removeEventListener("abort", stopped); resolve(); }, delay);
              attempt?.signal?.addEventListener("abort", stopped, { once: true });
              if (attempt?.signal?.aborted) stopped();
            });
            if (expired) throw new EffectFatalError("workflow_outcome_unknown", "原尝试等待期限已到，不再发送");
            if (attempt?.signal?.aborted) throw new EffectFatalError("managed_not_sent", "等待已停止，未再次发送");
            const current = this.deps.store.get("agents", agentId);
            if (!current || current.generation !== agent?.generation || current.currentTurnId !== attempt?.turnId ||
                this.live.get(agentId) !== start || start.quarantined)
              throw new EffectFatalError("managed_not_sent", "原会话或尝试已变化，未继续发送");
            const problem = managedAgentProblem(this.deps.store, current, this.deps.clock.now());
            if (problem) throw new EffectFatalError("managed_not_sent", problem);
            await this.verifyManagedStep(current);
            const order = current.workOrderId && this.deps.store.get("workOrders", current.workOrderId);
            if (order && order.managed?.repair?.retryTurn === attempt?.turnId)
              await this.verifyRepair(agentId, attempt!.turnId, start);
            await waiting(null);
            if (managed.planApproval) this.verifyPlanLaunch(current);
          }
        }
      };
      return await Promise.race([run(), deadline]);
    } catch (error) {
      if (managed && start) {
        // 旧连接可能继续回传 ready、审批或终态。只隔离本次发送的会话，进程仍由核心登记终止并等待退出。
        start.quarantined = true;
        if (this.live.get(agentId) === start) this.forgetIf(agentId, start.processId);
      }
      if (error instanceof EffectFatalError && error.failureKind === "managed_not_sent") throw error;
      if (error instanceof TurnPreflightError && start)
        throw new EffectFatalError(!managed ? "config_mismatch" : managed.planApproval ? "plan_not_sent" : "managed_not_sent", error.message);
      if (error instanceof EffectFatalError && !managed) throw error;
      if (managed || agent?.workflowId) throw new EffectFatalError("workflow_outcome_unknown", "受管请求发送后未得到原生 Agent 确认，原请求可能已经执行；已停止自动重试，请先核对结果");
      throw error;
    } finally {
      deadlineAbort.abort();
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** agent.* 动作的执行（5.5）。 */
  handlers(): Pick<
    EffectHandlers,
    "agent.start" | "agent.ensure_session" | "agent.send" | "agent.steer" | "agent.interrupt" | "agent.respond" | "agent.followup_report" | "agent.close_idle"
  > {
    return {
      "agent.start": async (e, ctx) => {
        const p = e.body.payload;
        const headCommit = await this.headOf(p.agentId);
        // 新会话的编号由决策函数预先生成、开会话前就落库（Claude，m4-spec 5.4）
        const l = await this.open(p.agentId, p.generation, null, p.sessionId, headCommit);
        this.need(p.agentId);
        const text = await this.workflowText(p.agentId, p.text);
        await this.workflowNativeCall(p.agentId, signal => l.session.startTurn({ turnId: p.turnId, text, signal }), l, { effectId: e.effectId, turnId: p.turnId, signal: ctx?.signal });
        return { nativeThreadId: l.session.nativeThreadId, processId: l.processId ?? "", headCommit, ...(l.environmentGeneration !== undefined ? { environmentGeneration: l.environmentGeneration } : {}) };
      },
      "agent.ensure_session": async (e, ctx) => {
        const p = e.body.payload;
        const a = this.deps.store.get("agents", p.agentId);
        if (!a?.nativeThreadId) throw new EffectFatalError("no_session", "没有可以恢复的原生线程");
        const l = await this.open(p.agentId, p.generation, a.nativeThreadId);
        this.need(p.agentId);
        if (p.turn) {
          const turn = p.turn;
          const text = await this.workflowText(p.agentId, turn.text);
          await this.workflowNativeCall(p.agentId, signal => l.session.startTurn({ turnId: turn.turnId, text, signal }), l, { effectId: e.effectId, turnId: turn.turnId, signal: ctx?.signal });
        }
        return { nativeThreadId: l.session.nativeThreadId, processId: l.processId ?? "", ...(l.environmentGeneration !== undefined ? { environmentGeneration: l.environmentGeneration } : {}) };
      },
      "agent.send": async (e, ctx) => {
        const text = await this.workflowText(e.body.payload.agentId, e.body.payload.text);
        const l = this.need(e.body.payload.agentId);
        const { agentId, turnId } = e.body.payload;
        if (e.body.payload.repair) await this.verifyRepair(agentId, turnId, l);
        await this.workflowNativeCall(agentId, signal => l.session.startTurn({ turnId, text, signal }), l, { effectId: e.effectId, turnId, signal: ctx?.signal });
        return {};
      },
      "agent.followup_report": async (e, ctx) => {
        const text = await this.workflowText(e.body.payload.agentId, e.body.payload.text);
        const l = this.need(e.body.payload.agentId);
        await this.workflowNativeCall(e.body.payload.agentId, signal => l.session.startTurn({ turnId: e.body.payload.turnId, text, signal }), l, { effectId: e.effectId, turnId: e.body.payload.turnId, signal: ctx?.signal });
        return {};
      },
      "agent.steer": async (e) => {
        const p = e.body.payload;
        const l = this.live.get(p.agentId);
        if (!l) return { steerResult: "no_active_turn" as const, outboxIds: p.outboxIds };
        const text = await this.workflowText(p.agentId, p.text);
        const steerResult = await this.workflowNativeCall(p.agentId, () => l.session.steer({ turnId: p.turnId, text }));
        return { steerResult, outboxIds: p.outboxIds };
      },
      "agent.interrupt": async (e) => {
        const l = this.live.get(e.body.payload.agentId);
        if (l) await l.session.interrupt({ turnId: e.body.payload.turnId });
        return {};
      },
      "agent.respond": async (e) => {
        const p = e.body.payload;
        const live = this.need(p.agentId);
        const agent = this.deps.store.get("agents", p.agentId);
        if (!agent) throw new EffectFatalError("no_session", "Agent 已不存在");
        const problem = managedResponseProblem(this.deps.store, agent, p.requestId,
          p.response.kind === "decision" ? p.response.optionId : null, live.generation);
        if (problem) throw new EffectFatalError("config_mismatch", problem);
        await live.session.respond({ requestId: p.requestId, response: p.response });
        return {};
      },
      "agent.close_idle": async (e) => {
        const p = e.body.payload;
        const l = this.live.get(p.agentId);
        if (!l || l.generation !== p.generation) return {};
        this.live.delete(p.agentId);
        this.revokeAll(p.agentId);
        await l.session.close().catch(() => {});
        if (l.processId) await this.deps.processes.terminate(l.processId, "idle_close");
        return {};
      },
    };
  }
}
