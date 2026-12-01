// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的 Codex（m7-spec 3.2、8.4、9.1、12.3）：每台机器一个条目 rt:codex@<机器编号>，一个条目一个驱动。
// - 驱动按 Linux 建（platform "linux"、windowsSandbox null），不包本机 Windows 沙箱的就绪等待（gatedDriver）；
// - app-server 的命令、CODEX_HOME、环境按服务器的事实和机器设置每次现算（agent-env.ts），经助手起（machine: remote）；
// - 检测的进程也经助手起，工作目录是服务器上的 clients/<实例编号>/tmp/；途中断线不算检测结果（MachineUnavailableError），
//   留着上一次的状态，连上后再测。
// 这里不碰本机的 fs、child_process、path（12.4 第 5 条）。
import { createCodexDriver, type AdapterLogger } from "@opendots/adapter-codex";
import { remoteRuntimeId, type AgentDriver, type AgentRuntime, type DriverProbe, type Machine, type ManagedChild, type MachineFacts, type ProcessManager, type SpawnMachine } from "@opendots/contracts";
import { ConnectionClosedError, FS_ERROR, FS_STAT_BATCH_MAX, RemoteOpError, type FsListResult } from "@opendots/remote-helper/protocol";
import type { RemoteAgentAccess } from "../agents/supervisor.ts";
import { managedProbeSpawn } from "../runtimes/probe-spawn.ts";
import { EffectFatalError } from "../types.ts";
import { remoteClaudeEnv, remoteCodexAgentEnv, remoteCodexAgentInheritEnv, remoteCodexAppServerEnv, remoteCodexBinary, remoteCodexHome, remoteDenyRead, remoteInheritEnv, remoteProbeCwd, type RemoteDirEntry } from "./agent-env.ts";
import { isMachineUnavailableError, MachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";

export interface RemoteCodexDeps {
  /** 开会话用的进程管理器（本机的 SpawnRecorder；远端的 spec 由它分派给 RemoteProcessManager）。 */
  processes: ProcessManager;
  /** 检测用的（能关上的那个，静默时一起关）。 */
  probeProcesses: Pick<ProcessManager, "spawn" | "terminate">;
  machine(machineId: string): Machine | null;
  instanceId(): string | null;
  logger?: AdapterLogger;
}

/** 机器和它的事实；还没探测过（没有 facts）的照"连不上"处理（4.8：连上、探测完再做）。 */
function machineWithFacts(deps: Pick<RemoteCodexDeps, "machine">, machineId: string): Machine & { facts: MachineFacts } {
  const m = deps.machine(machineId);
  if (!m) throw new EffectFatalError("config_mismatch", `服务器 ${machineId} 不存在`);
  if (!m.facts) throw new MachineUnavailableError(machineId, `还没探测过服务器 ${machineId}`);
  return m as Machine & { facts: MachineFacts };
}

/** 服务器上的 app-server 进程在哪台机器上起：带上要从服务器登录环境继承的变量名（app-server 要连模型服务，按联网算）。 */
export function remoteCodexMachine(m: Pick<Machine, "id" | "settings">): SpawnMachine {
  return { kind: "remote", machineId: m.id, inheritEnv: remoteInheritEnv(m, { network: true }) };
}

/**
 * 给服务器上的 Codex 条目建驱动。条目的 remote 设置、机器的设置和事实在每次开会话、检测时现读（改了不用重建）。
 * probeProcesses 不给时用 deps 里的（检测时 probeRemoteCodex 换成记着断线的那个）。
 */
export function createRemoteCodexDriver(rt: AgentRuntime, deps: RemoteCodexDeps): AgentDriver {
  const machineId = rt.machineId;
  if (!machineId || rt.kind !== "codex") throw new Error(`不是服务器上的 Codex 条目：${rt.id}`);
  const m = () => machineWithFacts(deps, machineId);
  return createCodexDriver({
    processManager: deps.processes,
    machine: () => remoteCodexMachine(m()),
    codexBinary: () => remoteCodexBinary(m(), rt),
    codexHome: () => remoteCodexHome(m(), rt),
    platform: "linux",
    windowsSandbox: null,
    baseEnv: () => {
      const mm = m();
      return remoteCodexAppServerEnv(mm, mm.facts);
    },
    ...(deps.logger ? { logger: deps.logger } : {}),
    trackSpend: true,
    probe: {
      // 检测进程经助手起；codex 的 ProbeSpawn 不给 cwd，用服务器上的 clients/<实例编号>/tmp/
      spawn: (command, args, opts) => {
        const mm = m();
        const instanceId = deps.instanceId();
        if (instanceId === null) throw new MachineUnavailableError(machineId, "还没连上过服务器，没有实例编号");
        return managedProbeSpawn(deps.probeProcesses, rt.id, remoteProbeCwd(mm.facts.home, instanceId), remoteCodexMachine(mm))(command, args, opts);
      },
    },
  });
}

/** 包一层检测用的进程管理器，记下这次检测途中有没有断线（起不来是因为连不上、进程随连接断了）。 */
export function lostTrackingProcesses(processes: Pick<ProcessManager, "spawn" | "terminate">): {
  processes: Pick<ProcessManager, "spawn" | "terminate">;
  lost(): boolean;
} {
  let lost = false;
  return {
    processes: {
      async spawn(spec) {
        let child: ManagedChild;
        try {
          child = await processes.spawn(spec);
        } catch (e) {
          if (isMachineUnavailableError(e)) lost = true;
          throw e;
        }
        // 先挂上：exited 带 lost 时，检测那边收到"退出"之前这里已经记下
        void child.exited.then(
          (st) => {
            if (st.lost === true) lost = true;
          },
          () => {},
        );
        return child;
      },
      terminate: (id, reason) => processes.terminate(id, reason),
    },
    lost: () => lost,
  };
}

export interface RemoteCodexProbeDeps extends RemoteCodexDeps {
  /** 这台机器现在连着的会话；没连着为 null。 */
  session(machineId: string): LocalMuxSession | null;
}

/**
 * 检测服务器上的 Codex 条目（3.2：检测经助手）。没连着、途中断了抛 MachineUnavailableError（执行器重排、不算尝试次数，
 * 连上时提前；上一次的状态留着，不拿"没装"冲掉）。返回检测结果和驱动的默认能力（照 codexRuntimeStatus）。
 */
export async function probeRemoteCodex(rt: AgentRuntime, deps: RemoteCodexProbeDeps): Promise<{ probe: DriverProbe; capabilities: AgentDriver["capabilities"] }> {
  const machineId = rt.machineId;
  if (!machineId) throw new Error(`不是服务器上的条目：${rt.id}`);
  const connected = () => {
    const s = deps.session(machineId);
    return s !== null && !s.isClosed;
  };
  if (!connected()) throw new MachineUnavailableError(machineId);
  machineWithFacts(deps, machineId);
  if (deps.instanceId() === null) throw new MachineUnavailableError(machineId, "还没连上过服务器，没有实例编号");
  const tracked = lostTrackingProcesses(deps.probeProcesses);
  const driver = createRemoteCodexDriver(rt, { ...deps, probeProcesses: tracked.processes });
  const p = await driver.probe();
  if (tracked.lost() || !connected()) throw new MachineUnavailableError(machineId, `检测服务器 ${machineId} 上的 Codex 时连接断了，连上再测`);
  return { probe: p, capabilities: driver.capabilities };
}

/**
 * 经助手的 fs.list 现列一层（8.4）：目录不在、不是目录返回 null；断线抛 MachineUnavailableError；
 * 超过上限只列了一部分（truncated）也抛（拒绝读取清单失败时关上：CODEX_HOME 整个拒绝，别的目录开不了）。
 */
export async function remoteListDir(session: LocalMuxSession | null, machineId: string, dir: string, opts: { prefix?: string } = {}): Promise<RemoteDirEntry[] | null> {
  if (session === null || session.isClosed) throw new MachineUnavailableError(machineId);
  let r: FsListResult;
  try {
    r = (await session.request("fs.list", { path: dir, ...(opts.prefix !== undefined ? { prefix: opts.prefix } : {}) })) as FsListResult;
  } catch (e) {
    if (e instanceof ConnectionClosedError) throw new MachineUnavailableError(machineId, `和服务器 ${machineId} 的连接断了，列不了 ${dir}`);
    if (e instanceof RemoteOpError && (e.code === FS_ERROR.notFound || e.code === FS_ERROR.notDirectory)) return null;
    throw e;
  }
  if (r.truncated) throw new Error(`服务器上的 ${dir}${opts.prefix !== undefined ? ` 里 ${opts.prefix}* 的` : ""}条目太多（超过 ${r.entries.length} 个），列不全`);
  return r.entries;
}

/** 经助手的 fs.statBatch（follow=false）看一批路径的样子（m7-spec 8.4，控制套接字的候选不跟随符号链接）：不存在为 null。 */
export async function remoteLstatBatch(session: LocalMuxSession | null, machineId: string, paths: readonly string[]): Promise<(RemoteDirEntry["type"] | null)[]> {
  if (session === null || session.isClosed) throw new MachineUnavailableError(machineId);
  const out: (RemoteDirEntry["type"] | null)[] = [];
  for (let i = 0; i < paths.length; i += FS_STAT_BATCH_MAX) {
    const part = paths.slice(i, i + FS_STAT_BATCH_MAX);
    let r: { stats: ({ type: RemoteDirEntry["type"] } | null)[] };
    try {
      r = (await session.request("fs.statBatch", { paths: part, follow: false })) as typeof r;
    } catch (e) {
      if (e instanceof ConnectionClosedError) throw new MachineUnavailableError(machineId, `和服务器 ${machineId} 的连接断了，看不了拒绝读取的路径`);
      throw e;
    }
    if (r.stats.length !== part.length) throw new Error(`fs.statBatch 回的条数不对：要 ${part.length} 条，回了 ${r.stats.length} 条`);
    out.push(...r.stats.map((st) => st?.type ?? null));
  }
  return out;
}

/** 经助手的 fs.realpathBatch 解析一批路径（m7-spec 8.4）：不存在、解析不了为 null；条数对不上当协议错。 */
export async function remoteRealpathBatch(session: LocalMuxSession | null, machineId: string, paths: readonly string[]): Promise<(string | null)[]> {
  if (session === null || session.isClosed) throw new MachineUnavailableError(machineId);
  const out: (string | null)[] = [];
  for (let i = 0; i < paths.length; i += FS_STAT_BATCH_MAX) {
    const part = paths.slice(i, i + FS_STAT_BATCH_MAX);
    let r: { paths: (string | null)[] };
    try {
      r = (await session.request("fs.realpathBatch", { paths: part })) as { paths: (string | null)[] };
    } catch (e) {
      if (e instanceof ConnectionClosedError) throw new MachineUnavailableError(machineId, `和服务器 ${machineId} 的连接断了，解析不了拒绝读取的路径`);
      throw e;
    }
    if (r.paths.length !== part.length) throw new Error(`fs.realpathBatch 回的条数不对：要 ${part.length} 条，回了 ${r.paths.length} 条`);
    out.push(...r.paths);
  }
  return out;
}

export interface RemoteAgentAccessDeps {
  machine(machineId: string): Machine | null;
  /** 这台机器上的条目（Claude 条目的配置目录、Codex 条目的 CODEX_HOME）。 */
  runtime(id: string): AgentRuntime | null;
  instanceId(): string | null;
  session(machineId: string): LocalMuxSession | null;
  /** 这台机器当前连接上助手报的转发端口；没连着为 null。 */
  forwardPort(machineId: string): number | null;
  /** 汇报服务给服务器上的 Agent 的地址（McpReportServer.urlFor）。 */
  mcpUrlFor(machineId: string, remotePort: number): string;
  logger?: { warn(msg: string, meta?: Record<string, unknown>): void };
}

/**
 * 服务器上的 Agent 的拒绝读取清单（8.4）、Codex 命令补的变量（9.1）和汇报地址（5.4）。CODEX_HOME 列不出来（不是断线）时整个 CODEX_HOME 拒绝读取、记一条警告；
 * clients/ 列不出来抛出去（宁可开不了，也不让别的实例的目录漏出来）。
 */
export function createRemoteAgentAccess(deps: RemoteAgentAccessDeps): RemoteAgentAccess {
  return {
    async denyRead(machineId, runtimeId) {
      const m = machineWithFacts(deps, machineId);
      const instanceId = deps.instanceId();
      if (instanceId === null) throw new MachineUnavailableError(machineId, "还没连上过服务器，没有实例编号");
      const rt = deps.runtime(runtimeId);
      const codexRt = rt?.kind === "codex" ? rt : deps.runtime(remoteRuntimeId("codex", machineId));
      const claudeRt = rt?.kind === "claude" ? rt : deps.runtime(remoteRuntimeId("claude", machineId));
      const codexHome = remoteCodexHome(m, codexRt);
      const effectiveCodexHome = codexHome ?? `${m.facts.home}/.codex`;
      let codexHomeUnlisted = false;
      const list = async (dir: string, opts?: { prefix?: string }): Promise<RemoteDirEntry[] | null> => {
        try {
          return await remoteListDir(deps.session(machineId), machineId, dir, opts);
        } catch (e) {
          if (isMachineUnavailableError(e) || dir !== effectiveCodexHome) throw e;
          deps.logger?.warn("列不出服务器上的 CODEX_HOME，整个拒绝读取", { machineId, error: e instanceof Error ? e.message : String(e) });
          codexHomeUnlisted = true;
          return null;
        }
      };
      return remoteDenyRead({
        home: m.facts.home,
        instanceId,
        codexHome,
        claudeConfigDir: claudeRt?.remote?.configDir ?? null,
        otherCodexHomes: [m.facts.codexHome],
        list,
        uid: m.facts.uid,
        realpath: (paths) => remoteRealpathBatch(deps.session(machineId), machineId, paths),
        lstat: (paths) => remoteLstatBatch(deps.session(machineId), machineId, paths),
        codexHomeUnlisted: () => codexHomeUnlisted,
        warn: (msg, meta) => deps.logger?.warn(msg, { machineId, ...meta }),
      });
    },
    agentEnv(machineId, network) {
      const m = deps.machine(machineId);
      if (!m) throw new EffectFatalError("config_mismatch", `服务器 ${machineId} 不存在`);
      return remoteCodexAgentEnv(m, network);
    },
    agentInheritEnv(machineId, network) {
      const m = deps.machine(machineId);
      if (!m) throw new EffectFatalError("config_mismatch", `服务器 ${machineId} 不存在`);
      return remoteCodexAgentInheritEnv(m, network);
    },
    externalEnv(machineId, network) {
      // 服务器上的 Claude（8.2）：照本机的 externalAgentEnv 按 network（监工给的 effectiveNetwork；Claude 总是 true）给不给代理
      const m = machineWithFacts(deps, machineId);
      return remoteClaudeEnv(m, m.facts, { network });
    },
    mcpUrl(machineId) {
      const port = deps.forwardPort(machineId);
      if (port === null) throw new MachineUnavailableError(machineId, `服务器 ${machineId} 的转发端口还没报上来`);
      return deps.mcpUrlFor(machineId, port);
    },
  };
}
