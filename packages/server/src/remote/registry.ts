// SPDX-License-Identifier: GPL-3.0-or-later
// 连接管理的入口（m7-spec 3.2）：machines.get(id) 拿这台机器的连接；机器的动作（machine.probe、machine.connect）在这里执行；
// 握手后报清理结果（4.4 第 4、5 步）；OpenDots 启动时自动连、关闭时最多等 10 秒（2.8、4.10）。
// 这台机器的 Host 和 Git（G1）在这里给；驱动、沙箱上下文由后面的块（A1、W1）往这里加。
// 转发（5.2）：每台机器一个 IngressGateway（不监听的 http.Server），助手开的转发通道交给它，再交给汇报服务的 handleIngress。
//
// 本文件只处理服务器上的东西和 OpenDots 自己的 known_hosts：本机的路径（数据目录下的 known_hosts、临时目录）由调用方算好传进来，
// 这里不 import node:fs、node:path、node:child_process（12.4 第 5 条）。
import { remoteRuntimeId, type Command, type CommandOutcome, type EffectResultOf, type Machine, type MachineFacts, type MachineLinkState } from "@opendots/contracts";
import type { Channel, HelperHello } from "@opendots/remote-helper/protocol";
import { Git } from "../git/git.ts";
import type { Host } from "../host/api.ts";
import type { Logger } from "../runtime/basics.ts";
import { tmpName } from "../runtime/tmp.ts";
import { EffectFatalError, type Clock, type CommandSink, type EffectHandlers, type ReadStore } from "../types.ts";
import { remoteCodexHome } from "./agent-env.ts";
import { BootstrapError, helperVersionOf, type InstallPayload, newNonce, runProbe } from "./bootstrap.ts";
import {
  connectBlocker,
  type ConnectionContext,
  createSshDialer,
  type Dialer,
  type LinkReport,
  MachineConnection,
  refreshedFactsProblem,
  SHUTDOWN_GRACE_MS,
  toMachineFacts,
} from "./connection.ts";
import { confirmHostKeys, fetchHostKeys, type HostKey, readHostKeys, removeHostKeys } from "./fingerprint.ts";
import { MachineUnavailableError } from "./errors.ts";
import { createRemoteHost } from "./host.ts";
import { IngressGateway, type IngressHandler } from "./ingress.ts";
import { isolationOf, type LocalMuxSession } from "./mux.ts";
import { probeRemoteSandbox } from "./sandbox.ts";
import { resolveSshProgram, type SshTarget } from "./ssh.ts";
import { createRemoteWorkspaceIo, type RemoteWorkspaceIo } from "./ws-read.ts";

export interface MachineRegistryDeps {
  store: Pick<ReadStore, "get" | "find" | "platformState">;
  bus: CommandSink;
  clock: Clock;
  logger: Logger;
  platform: NodeJS.Platform;
  /** 本机平台自己的环境（ssh 的白名单变量从这里取）。 */
  hostEnv: NodeJS.ProcessEnv;
  /** OpenDots 自己的 known_hosts（`<数据目录>/remote/known_hosts`，14.1）。 */
  knownHostsPath: string;
  /** 拿到了、还没确认的主机密钥（`<数据目录>/remote/pending_known_hosts`）：你确认后从这里搬进正式的 known_hosts。 */
  pendingKeysPath: string;
  /** 拿指纹用的临时目录（数据目录里的）。 */
  tmpDir: string;
  /** 要传过去的 helper.mjs、claude-runner.mjs。 */
  payload: () => Promise<InstallPayload>;
  /** Windows：odjob.exe（ssh.exe 放进"关闭即结束"的 Job，2.8、14.1）和 Job 名用的数据目录。 */
  odjob?: () => Promise<string>;
  dataDir?: string;
  /** ssh 程序（默认按 14.1：设置里填的，没填时 Linux 用 PATH 里的 ssh，Windows 用系统自带的）。测试用，给了就不看 configuredSshProgram。 */
  sshProgram?: () => string;
  /** 设置里填的 ssh 程序（settings.remote.sshProgram，第 20 节第 15 题）；为 null 用默认的。每次拨号、拿指纹时读。 */
  configuredSshProgram?: () => string | null;
  redact?: (s: string) => string;
  /** 换掉拨号（测试用进程内的假传输）。 */
  dialer?: Dialer;
  /** 转发进来的 /mcp 请求交给谁（app 里是汇报服务的 handleIngress，5.2）。不给：转发通道一律重置。 */
  ingress?: IngressHandler;
  newId?: () => string;
  /** 测试调小的数字。 */
  tuning?: Pick<ConnectionContext, "backoffMs" | "linkDebounceMs" | "handshakeTimeoutMs" | "heartbeat"> & {
    /** 重连时等旧连接上的 process.started 最多多久（settleStarts；不给用 START_SETTLE_TIMEOUT_MS）。 */
    startSettleTimeoutMs?: number;
  };
  /**
   * 服务器上的进程管理（RemoteProcessManager，P1 复核第 1 条）。给函数是因为它和连接管理互相引用（app.ts）。
   * 重连时报 ready 之前等旧连接上还没定下来的 process.started；报清理结果时排除这次连接起的进程。
   */
  remoteProcesses?: () => RegistryRemoteProcesses | null;
  /**
   * 每次连上、4.4 的清理结果报完以后（6.4）：处理服务器上平台上次连接时留下的 index.lock（app 里是 handleRemoteStaleLocks）。
   * gone 是这次确认没了、已经提交了 process.exited 的进程记录。做完（出错也算，自己记日志）这条连接才算"清理完了"（settled），
   * 然后调 onSettled（执行器把推迟的写索引的动作提到现在）。
   */
  afterCleanup?: (machineId: string, info: { gone: string[] }) => Promise<void>;
  /**
   * 这条连接清理完了（settled）；W1 起，沙箱探测（8.3）做完、结果提交了以后也调一次：推迟的检查、初始化
   * （沙箱还没探测完时推迟的）提到现在。
   */
  onSettled?: (machineId: string) => void;
  /** 沙箱探测的时限（测试调小）。 */
  sandboxProbeTimeoutMs?: number;
  /** 沙箱探测出错后自动再试的间隔（第 1、2……次出错后等多久，最后一个一直用；测试调小）。 */
  sandboxProbeRetryMs?: readonly number[];
}

/** goneBeforeKnown 每台机器最多记多少个。 */
const GONE_BEFORE_KNOWN_MAX = 4096;

/** tuning 里给连接的那几项（startSettleTimeoutMs 是给 settleStarts 的，不进 ConnectionContext）。 */
function connectionTuning(t: MachineRegistryDeps["tuning"]): Partial<ConnectionContext> {
  if (t === undefined) return {};
  const { startSettleTimeoutMs: _unused, ...rest } = t;
  return rest;
}

/** 沙箱探测出错（助手请求超时、回复格式不对等，不是连接断了）后自动再试的间隔：10 秒、30 秒、1、2 分钟，以后每 5 分钟。 */
const SANDBOX_PROBE_RETRY_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 300_000];

/** 这条连接上沙箱探测最近一次出错（8.3）：机器页写出来；连接换了、探测成功了就清掉。 */
export interface SandboxProbeFailure {
  error: string;
  at: string;
  /** 这条连接上连着出错的次数。 */
  attempts: number;
  /** 下一次自动再试的时间；正在再试时为 null。 */
  nextRetryAt: string | null;
}

interface ProbeFailureEntry extends SandboxProbeFailure {
  session: LocalMuxSession;
  timer: ReturnType<typeof setTimeout> | null;
}

/** 连接管理要用的远端进程管理的那一半。 */
export interface RegistryRemoteProcesses {
  /** 都定下来了返回 true；超时返回 false（这次不报 ready，退避重连）。timeoutMs 不给用进程管理器的默认值。 */
  settleStarts(machineId: string, timeoutMs?: number): Promise<boolean>;
  sessionProcessIds(session: LocalMuxSession): string[];
}

/** OpenDots 重启前留下的连接状态：重启后都当连不上（ssh 子进程不跟着本机重启，助手读到 EOF 已经清掉了）。 */
const LIVE_LINK: ReadonlySet<MachineLinkState> = new Set<MachineLinkState>(["connecting", "ready"]);
/** 启动时不自动连的（4.7：指纹不对、认证失败不自动重试；身份变了等你确认）。 */
const NO_AUTO: ReadonlySet<MachineLinkState> = new Set<MachineLinkState>(["host_key_changed", "auth_failed", "identity_changed"]);

export class MachineRegistry {
  private readonly conns = new Map<string, MachineConnection>();
  /** 每台机器一个转发入口（5.2）。 */
  private readonly gateways = new Map<string, IngressGateway>();
  /** 这次运行里断线时交代过的进程记录（重连确认后提交 machine_lost；别的是 OpenDots 重启前留下的，用 restart_cleanup，4.4 第 5 步）。 */
  private readonly lostThisRun = new Set<string>();
  /**
   * 助手在清理结果里报了"没了"、当时本机库里还不是 running 的进程记录编号（按机器）：旧连接上起的进程，process.started
   * 在清理结果报完以后才落库（P1 那条）。助手报完就删了运行记录，下次连上不会再提；那时它们要是 running、助手没提到，
   * 照这里记下的算"没了"（编号不会重用，确认没了的进程不会再活过来）。
   */
  private readonly goneBeforeKnown = new Map<string, Set<string>>();
  private readonly ctx: ConnectionContext;
  private stopped = false;
  private seq = 0;
  /** 每台机器的 Host 和 Git（事实变了——git 换了路径、home 变了——就重建）。 */
  private readonly hosts = new Map<string, { key: string; host: Host; git: Git }>();
  /** 清理和陈旧锁都处理完了的连接（6.4）。 */
  private readonly settledSessions = new WeakSet<LocalMuxSession>();
  /** 每台机器正在跑的沙箱探测（8.3）；跑着时又要探测的，跑完再来一次。 */
  private readonly probing = new Map<string, { run: Promise<void>; again: boolean }>();
  /** 每台机器这条连接上沙箱探测最近一次出错和自动再试的定时器（8.3）。 */
  private readonly probeFailures = new Map<string, ProbeFailureEntry>();
  private readonly deps: MachineRegistryDeps;

  constructor(deps: MachineRegistryDeps) {
    this.deps = deps;
    const ingress = deps.ingress;
    const sshProgram = (): string => this.sshProgram();
    const dial =
      deps.dialer ??
      createSshDialer({
        platform: deps.platform,
        hostEnv: deps.hostEnv,
        ...(deps.odjob ? { odjob: deps.odjob } : {}),
        ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
        knownHostsPath: deps.knownHostsPath,
        sshProgram,
        instanceId: () => this.instanceId(),
        payload: deps.payload,
        ensureKnownHosts: (m) => this.ensureKnownHosts(m),
        codexHome: (m) => this.codexHomeOf(m.id),
        fetchChangedKeys: (m, target) => this.fetchAndStashKeys(m, target).then((keys) => (keys.length > 0 ? keys.map((k) => k.fingerprint) : null)),
        ...(deps.redact ? { redact: deps.redact } : {}),
        log: deps.logger,
      });
    this.ctx = {
      machine: (id) => deps.store.get("machines", id) ?? null,
      instanceId: () => this.instanceId(),
      runningProcessIds: (id) => deps.store.find("processes", { machineId: id, status: "running" }).map((p) => p.id),
      keepTmp: (id) => ({
        agents: deps.store
          .find("agents", { machineId: id })
          .filter((a) => a.status !== "archived")
          .map((a) => tmpName(a.id)),
        // 握手时新连接还没起任何检查，上一次连接的检查都已经停了：不留
        runs: [],
      }),
      submitLink: (id, r) => this.submitLink(id, r),
      submitFacts: (id, facts) => this.submitFacts(id, facts),
      onReady: (id, hello) => this.settle(id, hello),
      onLost: (_id, lost) => {
        for (const p of lost) this.lostThisRun.add(p);
      },
      beforeReady: async (id) => {
        const pm = deps.remoteProcesses?.() ?? null;
        if (pm === null) return true;
        const timeoutMs = deps.tuning?.startSettleTimeoutMs;
        return timeoutMs === undefined ? pm.settleStarts(id) : pm.settleStarts(id, timeoutMs);
      },
      ...(ingress ? { onIngress: (id: string, ch: Channel, port: number) => this.gateway(id, ingress).accept(ch, port) } : {}),
      dial,
      nowMs: () => deps.clock.nowMs(),
      nowIso: () => deps.clock.now(),
      log: deps.logger,
      ...connectionTuning(deps.tuning),
    };
  }

  /** 这台机器的连接；还没建过为 null。 */
  get(machineId: string): MachineConnection | null {
    return this.conns.get(machineId) ?? null;
  }

  /** 这台机器的连接（没有就建一个，不自动连）。 */
  connection(machineId: string): MachineConnection {
    let c = this.conns.get(machineId);
    if (c === undefined) {
      if (this.stopped) throw new Error("连接管理已经关了");
      c = new MachineConnection(machineId, this.ctx);
      this.conns.set(machineId, c);
    }
    return c;
  }

  /**
   * 这台机器的 Host（3.3）：文件操作、git 都经这条连接上的助手。机器记录不在抛错（绝不回落本机）；
   * 还没探测过、还没有实例编号的抛 MachineUnavailableError（等连上）。调用时不要求连着：每次操作时才找连接。
   */
  host(machineId: string): Host {
    return this.entry(machineId).host;
  }

  /** 这台机器的 Git（6.1）：binary 是探测到的 git，hooksDir 是服务器上的 `clients/<实例编号>/empty-hooks`，环境是服务器的事实。 */
  git(machineId: string): Git {
    return this.entry(machineId).git;
  }

  /**
   * Dot 读这台机器上的文件、登记项目前探测（第 7 节，D1）：经这条连接上的助手的 ws.*。机器记录不在抛错（绝不回落本机）；
   * 调用时不要求连着，每次读时才找连接，连不上抛 MachineUnavailableError。
   */
  workspaceIo(machineId: string): RemoteWorkspaceIo {
    const m = this.deps.store.get("machines", machineId);
    if (!m) throw new Error(`服务器 ${machineId} 不在了`);
    return createRemoteWorkspaceIo({
      machineId,
      machineName: m.name,
      gitBinary: m.facts?.programs.git?.path ?? null,
      session: () => this.get(machineId)?.current ?? null,
    });
  }

  private entry(machineId: string): { key: string; host: Host; git: Git } {
    const m = this.deps.store.get("machines", machineId);
    if (!m) throw new Error(`服务器 ${machineId} 不在了`);
    const instanceId = this.instanceId();
    const facts = m.facts;
    if (instanceId === null || facts === null) throw new MachineUnavailableError(machineId, `服务器 ${m.name} 还没连上过`);
    const binary = facts.programs.git?.path ?? null;
    if (binary === null) throw new Error(`服务器 ${m.name} 上没有找到 git`);
    const { PATH, HOME, USER, SHELL, LANG } = facts.env;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ PATH, HOME, USER, SHELL, LANG })) if (v !== undefined) env[k] = v;
    const key = JSON.stringify([instanceId, facts.home, binary, env]);
    const have = this.hosts.get(machineId);
    if (have?.key === key) return have;
    const host = createRemoteHost({ machineId, session: () => this.get(machineId)?.current ?? null, home: facts.home, instanceId, env });
    const made = { key, host, git: new Git({ host, binary }) };
    this.hosts.set(machineId, made);
    return made;
  }

  /**
   * 断线之后才登记上的进程（RemoteProcessManager 的 lateLost，P1 复核第 1 条）：交给这台机器的连接补报 offline。
   * 这次运行里已经交代过的不再报。
   */
  reportLateLost(machineId: string, session: LocalMuxSession, processIds: string[]): void {
    const fresh = processIds.filter((p) => !this.lostThisRun.has(p));
    if (fresh.length === 0) return;
    const c = this.conns.get(machineId);
    if (c === undefined) {
      for (const p of fresh) this.lostThisRun.add(p);
      return;
    }
    c.reportLateLost(session, fresh);
  }

  /**
   * 这台机器现在连着，并且这次连上以后上一次留下的进程的清理、陈旧锁的处理都做完了（4.4、6.4）。
   * 没做完时写索引的动作（检查点、快进）推迟，免得撞上上次留下、还没清的 index.lock。
   */
  settled(machineId: string): boolean {
    const s = this.get(machineId)?.current ?? null;
    return s !== null && !s.isClosed && this.settledSessions.has(s);
  }

  /** 这台机器当前连接上助手报的转发端口（5.4 的 mcp.urlFor 用）；没连着、没报为 null。 */
  forwardPort(machineId: string): number | null {
    return this.get(machineId)?.hello?.forwardPort ?? null;
  }

  private gateway(machineId: string, handler: IngressHandler): IngressGateway {
    if (this.stopped) throw new Error("连接管理已经关了");
    let g = this.gateways.get(machineId);
    if (g === undefined) {
      g = new IngressGateway(machineId, handler, this.deps.logger);
      this.gateways.set(machineId, g);
    }
    return g;
  }

  private closeGateway(machineId: string): void {
    this.gateways.get(machineId)?.close();
    this.gateways.delete(machineId);
  }

  instanceId(): string | null {
    return this.deps.store.platformState("remote_instance")?.instanceId ?? null;
  }

  /**
   * 启动（第 6 步之后）：重启前记成连着、正在连的，先记成连不上（ssh 子进程随上一个 OpenDots 断了）；
   * 然后自动连启用了、指纹和身份都确认过的机器。不等连上。
   */
  async start(): Promise<void> {
    for (const m of this.deps.store.find("machines", {})) {
      if (this.stopped) return;
      if (LIVE_LINK.has(m.link.state)) {
        await this.submitLink(m.id, { state: "offline", reason: "OpenDots 重启了，重新连接", lostProcessIds: [], observedHostKeys: null, observedIdentity: null });
      }
      if (connectBlocker(m) === null && !NO_AUTO.has(m.link.state)) this.connection(m.id).connect({ manual: true });
    }
  }

  /** 正常关闭（2.8、4.10）：每条连接关 stdin，最多等 10 秒（一起等），再关 ssh。 */
  async shutdown(graceMs = SHUTDOWN_GRACE_MS): Promise<void> {
    this.stopped = true;
    this.dropProbeRetries();
    for (const id of this.gateways.keys()) this.closeGateway(id);
    await Promise.all([...this.conns.values()].map((c) => c.shutdown(graceMs).catch((e: unknown) => this.deps.logger.warn("关闭服务器连接出错", { machineId: c.machineId, error: String(e) }))));
  }

  /** 模拟崩溃：马上杀掉所有 ssh，不提交任何东西。 */
  kill(): void {
    this.stopped = true;
    this.dropProbeRetries();
    for (const id of this.gateways.keys()) this.closeGateway(id);
    for (const c of this.conns.values()) c.kill();
  }

  /** 机器的动作（12.2）：拿指纹、重新探测、连接和断开。装 SDK 在 remote/claude.ts（A2），app.ts 接。 */
  handlers(): Pick<EffectHandlers, "machine.probe" | "machine.connect"> {
    return {
      "machine.probe": async (e) => {
        const { machineId, what } = e.body.payload;
        const m = this.deps.store.get("machines", machineId);
        if (!m) throw new EffectFatalError("not_found", `服务器 ${machineId} 已经删了`);
        if (what === "host_key") await this.probeHostKey(m);
        else await this.refreshFacts(m);
        return {} as EffectResultOf<"machine.probe">;
      },
      "machine.connect": async (e) => {
        const { machineId, action } = e.body.payload;
        const m = this.deps.store.get("machines", machineId);
        if (action === "disconnect") {
          const c = this.get(machineId);
          if (m === null) {
            // 删机器（4.8）：断开，连接对象扔掉，known_hosts 里它的行也删掉
            if (c !== null) {
              await c.disconnect("服务器已经删了");
              c.kill();
              this.conns.delete(machineId);
            }
            this.hosts.delete(machineId);
            this.closeGateway(machineId);
            await removeHostKeys(this.deps.knownHostsPath, machineId).catch(() => {});
            await removeHostKeys(this.deps.pendingKeysPath, machineId).catch(() => {});
          } else if (c !== null) {
            await c.disconnect(m.enabled ? "你断开了和服务器的连接" : "服务器停用了");
          }
          return {} as EffectResultOf<"machine.connect">;
        }
        if (!m) throw new EffectFatalError("not_found", `服务器 ${machineId} 已经删了`);
        if (this.stopped) throw new EffectFatalError("other", "OpenDots 正在关闭");
        const c = this.connection(machineId);
        if (action === "reconnect") c.reconnect();
        else c.connect({ manual: true });
        // 不等连上：结果走 machine.link（连接、探测、安装可能要几分钟，不占着这台机器的动作队列）
        return {} as EffectResultOf<"machine.connect">;
      },
    };
  }

  /** 这次拨号、拿指纹用的 ssh 程序（14.1）：测试的替换项 → 设置里填的 → 默认的。找不到抛 SshConfigError。 */
  private sshProgram(): string {
    if (this.deps.sshProgram) return this.deps.sshProgram();
    return resolveSshProgram({ platform: this.deps.platform, hostEnv: this.deps.hostEnv, configured: this.deps.configuredSshProgram?.() ?? null });
  }

  // ---- 指纹（14.2） ----

  private target(m: Machine): SshTarget {
    const program = this.sshProgram();
    return { program, alias: m.sshAlias, port: m.port, machineId: m.id, knownHostsPath: this.deps.knownHostsPath, platform: this.deps.platform };
  }

  private spawnOpts() {
    return {
      platform: this.deps.platform,
      hostEnv: this.deps.hostEnv,
      ...(this.deps.odjob ? { odjob: this.deps.odjob } : {}),
      ...(this.deps.dataDir ? { dataDir: this.deps.dataDir } : {}),
      ...(this.deps.redact ? { redact: this.deps.redact } : {}),
    };
  }

  /** 拿指纹，密钥存进"待确认"的文件（你确认后搬进正式的 known_hosts）。 */
  private async fetchAndStashKeys(m: Machine, target: SshTarget): Promise<HostKey[]> {
    const r = await fetchHostKeys(target, { ...this.spawnOpts(), tmpDir: this.deps.tmpDir });
    if (r.keys.length > 0) await confirmHostKeys(this.deps.pendingKeysPath, m.id, r.keys);
    return r.keys;
  }

  private async probeHostKey(m: Machine): Promise<void> {
    let target: SshTarget;
    try {
      target = this.target(m);
    } catch (e) {
      await this.submit("machine.host_key_result", { machineId: m.id, ok: false, fingerprints: [], message: e instanceof Error ? e.message : String(e) });
      return;
    }
    const r = await fetchHostKeys(target, { ...this.spawnOpts(), tmpDir: this.deps.tmpDir });
    if (r.keys.length > 0) {
      await confirmHostKeys(this.deps.pendingKeysPath, m.id, r.keys);
      await this.submit("machine.host_key_result", { machineId: m.id, ok: true, fingerprints: r.keys.map((k) => k.fingerprint), message: null });
      return;
    }
    const tail = r.stderr.trim().split("\n").at(-1)?.slice(0, 300) ?? "";
    const why = r.failure === "unreachable" ? "连不上服务器" : r.failure === "auth_failed" ? "ssh 认证失败" : "服务器没有给出主机密钥";
    await this.submit("machine.host_key_result", { machineId: m.id, ok: false, fingerprints: [], message: tail ? `${why}：${tail}` : why });
  }

  /**
   * 连接前：你确认过的指纹（Machine.hostKeys）对应的密钥要在正式的 known_hosts 里（14.2 第 3 步）。
   * 已经都在就不动；不在的从"待确认"的文件里找，找齐了一起写进去。找不齐返回 false。
   */
  private async ensureKnownHosts(m: Machine): Promise<boolean> {
    const want = new Set(m.hostKeys);
    if (want.size === 0) return false;
    const have = await readHostKeys(this.deps.knownHostsPath, m.id);
    const haveFps = new Set(have.map((k) => k.fingerprint));
    if (have.length > 0 && have.every((k) => want.has(k.fingerprint)) && [...want].every((f) => haveFps.has(f))) return true;
    const pool = new Map<string, HostKey>();
    for (const k of [...have, ...(await readHostKeys(this.deps.pendingKeysPath, m.id))]) if (want.has(k.fingerprint)) pool.set(k.fingerprint, k);
    if (![...want].every((f) => pool.has(f))) return false;
    await confirmHostKeys(this.deps.knownHostsPath, m.id, [...pool.values()]);
    await removeHostKeys(this.deps.pendingKeysPath, m.id).catch(() => {});
    return true;
  }

  // ---- 重新检测（2.3） ----

  /** 这台机器的 Codex 条目用的 CODEX_HOME（remote.configDir）：探测时按它检查 codex 的登录状态；没设为 null（~/.codex）。 */
  private codexHomeOf(machineId: string): string | null {
    return this.deps.store.get("agentRuntimes", remoteRuntimeId("codex", machineId))?.remote?.configDir ?? null;
  }

  /**
   * 重新检测：再跑一次探测脚本（短命的 `sh -s` 连接），校验过的事实提交 machine.facts。
   * 隔离方式取当前连接握手时助手报的。规格里的助手 op `facts.refresh` 没用：探测脚本本来就是事实的来源，结果一样。
   */
  private async refreshFacts(m: Machine): Promise<void> {
    const instanceId = this.instanceId();
    if (instanceId === null) throw new EffectFatalError("invalid_state", "还没有实例编号");
    if (!(await this.ensureKnownHosts(m))) throw new EffectFatalError("invalid_state", `本机没有服务器 ${m.name} 已确认的主机密钥`);
    const payload = await this.deps.payload();
    const sha = helperVersionOf;
    let facts;
    try {
      facts = await runProbe(
        this.target(m),
        {
          nonce: newNonce(),
          instanceId,
          helperVersion: sha(payload.helper),
          runnerHash: payload.runner === null ? null : sha(payload.runner),
          settings: m.settings.paths,
          codexHome: this.codexHomeOf(m.id),
        },
        this.spawnOpts(),
      );
    } catch (e) {
      if (e instanceof BootstrapError && (e.kind === "facts" || e.kind === "script" || e.sshFailure === "auth_failed" || e.sshFailure === "host_key_changed")) {
        throw new EffectFatalError("other", e.message);
      }
      throw e;
    }
    const hello = this.get(m.id)?.hello ?? null;
    // 身份、boot id、home 要和记下的、当前连接的对得上（3.5）：探测按库里现在的别名跑，连着时改过别名的会跑到另一个账号上
    const latest = this.deps.store.get("machines", m.id) ?? m;
    const problem = refreshedFactsProblem(facts, { identity: latest.identity, hello, home: hello === null ? null : (latest.facts?.home ?? null) });
    if (problem !== null) throw new EffectFatalError("invalid_state", problem);
    // 沙箱的结果清掉、当"还没探测完"，紧接着重新探测（8.3：你装好 bubblewrap 后点"重新检测"，过了就恢复正常档位）。
    // 不沿用上次的：探测完之前 core 不派这台机器上的 Codex（N1 复核第 1 条）
    await this.submitFacts(m.id, {
      ...toMachineFacts(facts, { isolation: hello ? isolationOf(hello.isolation) : (m.facts?.isolation ?? null), probedAt: this.deps.clock.now() }),
      sandbox: null,
    });
    await this.probeSandbox(m.id);
  }

  // ---- 握手后的清理结果（4.4 第 4、5 步） ----

  /**
   * 助手报的清理结果：只认这台机器上、本机库里还是 running 的进程记录，别的记日志后丢掉（助手不可信）。
   * 提交 machine.cleaned（unmentioned = 这台机器上 running、助手一个字没提的）；接受了再对每个 gone 提交 process.exited：
   * 这次运行里断线时交代过的用 machine_lost，OpenDots 重启前留下的用 restart_cleanup。
   */
  /** 握手过了、报了 ready（4.4 第 4～6 步，6.4）：报清理结果，处理陈旧锁，然后这条连接算清理完了。 */
  private async settle(machineId: string, hello: HelperHello): Promise<void> {
    const session = this.get(machineId)?.current ?? null;
    let gone: string[] = [];
    try {
      gone = await this.reportCleanup(machineId, hello);
      if (this.deps.afterCleanup && session !== null && !session.isClosed) await this.deps.afterCleanup(machineId, { gone });
    } catch (e) {
      this.deps.logger.warn("连上之后的清理没做完", { machineId, error: String(e) });
    } finally {
      if (session !== null && !session.isClosed) {
        this.settledSessions.add(session);
        this.deps.onSettled?.(machineId);
        // 8.3：每次连上跑一次沙箱探测（不挡别的动作：检查点、快进照常；检查在没探测过时推迟）
        void this.probeSandbox(machineId);
      }
    }
  }

  // ---- 沙箱探测（8.3） ----

  /**
   * 跑一次沙箱探测，结果写进 facts.sandbox（只改这一项，别的事实照库里最新的）。连不上、连接中途断了的不提交，下次连上再探测。
   * 同一台机器一次只跑一个；跑着时又要探测的（比如你点了"重新检测"），跑完再来一次。返回这一轮（含补的那次）跑完。
   * 连接还在、探测本身出错的（助手请求超时、回复格式不对……）：不提交（结果不可信，照旧当"还没探测完"，不派这台机器上的 Codex），
   * 记下错误给机器页写出来，过一会儿自动再试（SANDBOX_PROBE_RETRY_MS），不用等重连或者你点"重新检测"。
   */
  probeSandbox(machineId: string): Promise<void> {
    const cur = this.probing.get(machineId);
    if (cur !== undefined) {
      cur.again = true;
      return cur.run;
    }
    this.cancelProbeRetry(machineId);
    const entry = { run: Promise.resolve(), again: false };
    entry.run = (async () => {
      do {
        entry.again = false;
        const session = this.get(machineId)?.current ?? null;
        try {
          if (await this.probeOnce(machineId)) this.clearProbeFailure(machineId);
        } catch (e) {
          this.deps.logger.warn("沙箱探测没做完", { machineId, error: String(e) });
          this.noteProbeFailure(machineId, session, e);
        }
      } while (entry.again && !this.stopped);
      this.scheduleProbeRetry(machineId);
    })().finally(() => this.probing.delete(machineId));
    this.probing.set(machineId, entry);
    return entry.run;
  }

  /** 这条连接上沙箱探测最近一次出错（机器页的检测表写出来）；没出错、连接已经换了的为 null。 */
  sandboxProbeFailure(machineId: string): SandboxProbeFailure | null {
    const f = this.probeFailures.get(machineId);
    if (!f || !this.probeFailureLive(machineId, f.session)) return null;
    return { error: f.error, at: f.at, attempts: f.attempts, nextRetryAt: f.nextRetryAt };
  }

  private probeFailureLive(machineId: string, session: LocalMuxSession | null): session is LocalMuxSession {
    return !this.stopped && session !== null && !session.isClosed && this.get(machineId)?.current === session;
  }

  private noteProbeFailure(machineId: string, session: LocalMuxSession | null, e: unknown): void {
    if (!this.probeFailureLive(machineId, session)) return;
    const prev = this.probeFailures.get(machineId);
    if (prev?.timer) clearTimeout(prev.timer);
    const raw = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim() || "未知错误";
    const text = this.deps.redact ? this.deps.redact(raw) : raw;
    this.probeFailures.set(machineId, {
      session,
      attempts: prev?.session === session ? prev.attempts + 1 : 1,
      error: text.length <= 300 ? text : `${text.slice(0, 299)}…`,
      at: this.deps.clock.now(),
      nextRetryAt: null,
      timer: null,
    });
  }

  private clearProbeFailure(machineId: string): void {
    this.cancelProbeRetry(machineId);
    this.probeFailures.delete(machineId);
  }

  /** 停掉等着的自动再试（马上要探测了），出错记录留着（探测成功了才清）。 */
  private cancelProbeRetry(machineId: string): void {
    const f = this.probeFailures.get(machineId);
    if (f?.timer) clearTimeout(f.timer);
    if (f) {
      f.timer = null;
      f.nextRetryAt = null;
    }
  }

  private scheduleProbeRetry(machineId: string): void {
    const f = this.probeFailures.get(machineId);
    if (!f || f.timer) return;
    if (!this.probeFailureLive(machineId, f.session)) {
      this.probeFailures.delete(machineId);
      return;
    }
    const steps = this.deps.sandboxProbeRetryMs ?? SANDBOX_PROBE_RETRY_MS;
    const delay = steps[Math.min(f.attempts, steps.length) - 1] ?? 300_000;
    f.nextRetryAt = new Date(this.deps.clock.nowMs() + delay).toISOString();
    f.timer = setTimeout(() => {
      f.timer = null;
      f.nextRetryAt = null;
      if (this.probeFailures.get(machineId) !== f || !this.probeFailureLive(machineId, f.session)) return;
      void this.probeSandbox(machineId);
    }, delay);
    f.timer.unref?.();
  }

  private dropProbeRetries(): void {
    for (const f of this.probeFailures.values()) if (f.timer) clearTimeout(f.timer);
    this.probeFailures.clear();
  }

  /** 跑一次；提交了结果返回 true，连不上、中途断了没提交的返回 false，探测本身出错的抛出。 */
  private async probeOnce(machineId: string): Promise<boolean> {
    if (this.stopped) return false;
    const session = this.get(machineId)?.current ?? null;
    const m = this.deps.store.get("machines", machineId);
    const instanceId = this.instanceId();
    if (session === null || session.isClosed || !m || m.facts === null || instanceId === null) return false;
    const sandbox = await probeRemoteSandbox({
      machine: m,
      host: this.host(machineId),
      instanceId,
      claudeConfigDir: this.deps.store.get("agentRuntimes", remoteRuntimeId("claude", machineId))?.remote?.configDir ?? null,
      codexHome: remoteCodexHome(m, this.deps.store.get("agentRuntimes", remoteRuntimeId("codex", machineId)) ?? null),
      request: (op, params) => session.request(op, params),
      ...(this.deps.redact ? { redactText: this.deps.redact } : {}),
      ...(this.deps.sandboxProbeTimeoutMs !== undefined ? { timeoutMs: this.deps.sandboxProbeTimeoutMs } : {}),
    });
    // 探测期间连接断了：结果不一定可信（可能是被断线打断的），不提交
    if (session.isClosed || this.get(machineId)?.current !== session) return false;
    const latest = this.deps.store.get("machines", machineId);
    if (!latest || latest.facts === null) return false;
    if (sandbox.state === "unavailable") this.deps.logger.warn("服务器上 Codex 的沙箱用不了", { machineId, reason: sandbox.reason });
    await this.submitFacts(machineId, { ...latest.facts, sandbox });
    this.deps.onSettled?.(machineId);
    return true;
  }

  /** 报清理结果；返回确认没了、提交了 process.exited 的进程记录编号。 */
  async reportCleanup(machineId: string, hello: HelperHello): Promise<string[]> {
    const m = this.deps.store.get("machines", machineId);
    if (!m) return [];
    // 这次连接起的（报 ready 之后、到这里之间起的）不是"上一次留下的"（4.4 第 5 步），不报
    const current = this.get(machineId)?.current ?? null;
    const mine = new Set(current === null ? [] : (this.deps.remoteProcesses?.()?.sessionProcessIds(current) ?? []));
    const running = new Set(
      this.deps.store
        .find("processes", { machineId, status: "running" })
        .map((p) => p.id)
        .filter((id) => !mine.has(id)),
    );
    const taken = new Set<string>();
    const pick = (ids: readonly string[]): string[] => {
      const out: string[] = [];
      for (const id of ids) {
        if (!running.has(id) || taken.has(id)) continue;
        taken.add(id);
        out.push(id);
      }
      return out;
    };
    const gone = pick(hello.cleanup.gone);
    const stuck = pick(hello.cleanup.stuck);
    const unknown = pick(hello.cleanup.unknown);
    // 这次助手一个字没提、以前报过"没了"而当时本机还不认识的（goneBeforeKnown）：照样算没了
    const earlier = this.goneBeforeKnown.get(machineId) ?? new Set<string>();
    gone.push(...pick([...running].filter((id) => earlier.has(id))));
    const unmentioned = [...running].filter((id) => !taken.has(id));
    const dropped = [...hello.cleanup.gone, ...hello.cleanup.stuck, ...hello.cleanup.unknown].filter((id) => !running.has(id));
    if (dropped.length > 0) this.deps.logger.warn("助手报的清理结果里有本机不认识的进程编号，丢掉", { machineId, count: dropped.length, sample: dropped.slice(0, 5) });
    // 助手报了没了、本机这边不是 running 的：本机库里有记录（以前报回过、本机记过结束）的不用再交代，让助手删记录；
    // 本机还不认识的（登记还没落库）留着别删，记进 goneBeforeKnown，等以后它 running 时照样算没了
    const notRunningGone = hello.cleanup.gone.filter((id) => !running.has(id) && !mine.has(id));
    const strayGone = notRunningGone.filter((id) => this.deps.store.get("processes", id) !== null);
    this.rememberGoneBeforeKnown(machineId, notRunningGone.filter((id) => this.deps.store.get("processes", id) === null));
    if (running.size === 0 && m.pendingCleanup === null) {
      await this.forgetOnHelper(machineId, current, strayGone);
      return [];
    }
    const out = await this.submit("machine.cleaned", { machineId, gone, stuck, unknown, unmentioned });
    if (out?.status !== "accepted") return [];
    const exited: string[] = [];
    for (const processId of gone) {
      const reason = this.lostThisRun.has(processId) ? "machine_lost" : "restart_cleanup";
      const r = await this.submit("process.exited", { processId, exitCode: null, signal: null, terminateReason: reason });
      if (r?.status === "accepted") {
        this.lostThisRun.delete(processId);
        earlier.delete(processId);
        exited.push(processId);
      }
    }
    if (earlier.size === 0) this.goneBeforeKnown.delete(machineId);
    await this.forgetOnHelper(machineId, current, [...exited, ...strayGone]);
    return exited;
  }

  /** 记下助手报了"没了"、本机还不认识的编号（最多 GONE_BEFORE_KNOWN_MAX 个，满了扔最早的）。 */
  private rememberGoneBeforeKnown(machineId: string, ids: readonly string[]): void {
    if (ids.length === 0) return;
    const set = this.goneBeforeKnown.get(machineId) ?? new Set<string>();
    for (const id of ids) {
      set.delete(id);
      set.add(id);
    }
    while (set.size > GONE_BEFORE_KNOWN_MAX) set.delete(set.values().next().value as string);
    this.goneBeforeKnown.set(machineId, set);
  }

  /**
   * 本机已经记下结束（process.exited 接受了）的，才让助手删运行记录（4.2：报回了本机才删；N1 复核 LIFE-7）。
   * 没提交成的留着，下次连上助手照样报没了。删不掉（连接断了、助手说进程还在）的只记日志，下次连上再来。
   */
  private async forgetOnHelper(machineId: string, session: LocalMuxSession | null, ids: readonly string[]): Promise<void> {
    if (session === null) return;
    for (const processId of ids) {
      if (session.isClosed) return;
      await session.request("proc.forget", { processId }).catch((e: unknown) => this.deps.logger.warn("让服务器删运行记录失败", { machineId, processId, error: String(e) }));
    }
  }

  // ---- 提交 ----

  private async submitLink(machineId: string, r: LinkReport): Promise<void> {
    if (!this.deps.store.get("machines", machineId)) return;
    await this.submit("machine.link", {
      machineId,
      state: r.state,
      reason: r.reason,
      lostProcessIds: r.lostProcessIds,
      observedHostKeys: r.observedHostKeys,
      observedIdentity: r.observedIdentity,
    });
  }

  /** 别处（装好 SDK，8.2）改了事实后提交 machine.facts。 */
  submitMachineFacts(machineId: string, facts: MachineFacts): Promise<void> {
    return this.submitFacts(machineId, facts);
  }

  private async submitFacts(machineId: string, facts: MachineFacts): Promise<void> {
    await this.submit("machine.facts", { machineId, facts });
  }

  /** 以 actor=runtime 提交。被拒绝、出错只记日志，返回结果（出错为 null）。 */
  private async submit<T extends Command["body"]["type"]>(type: T, payload: Extract<Command["body"], { type: T }>["payload"]): Promise<CommandOutcome | null> {
    const id = this.deps.newId?.() ?? `${this.deps.clock.nowMs()}-${++this.seq}`;
    try {
      const out = await this.deps.bus.submit({ commandId: `cmd:remote:${type}:${id}`, actor: "runtime", issuedAt: this.deps.clock.now(), body: { type, payload } as Command["body"] });
      if (out.status === "rejected") this.deps.logger.warn(`提交 ${type} 被拒绝`, { code: out.code, message: out.message });
      return out;
    } catch (e) {
      this.deps.logger.warn(`提交 ${type} 出错`, { error: String(e) });
      return null;
    }
  }
}
