// SPDX-License-Identifier: GPL-3.0-or-later
// 一台机器的连接（m7-spec 3.2、3.5、3.6、4.6、4.7、2.8）：MachineConnection 管连接、握手、身份核对、心跳、断开、退避重连，
// 报 machine.link（去抖）。真正起 ssh 的是 Dialer（createSshDialer：探测 → 需要时安装 → 主连接 → 找握手行）；
// 测试可以换成进程内的假传输。
//
// - 握手（3.5）：本机先发 HELLO，助手回 HELLO。逐项核对（3.5 的事实校验表、14.4：助手不可信）：版本是本机传过去的那一版、
//   转发端口不在禁用表里、boot id 和身份跟探测时的一样。有一项不合格，link 记 unsupported，不自动重试。
// - 身份（3.5）：握手里的身份和 Machine.identity 对不上，link 记 identity_changed，不认这次的清理结果，断开，等你确认。
//   第一次连上时 identity 为 null，ready 带上看到的身份，由 core 记下。
// - 心跳（3.6）：Mux 每 15 秒发 PING；45 秒内没收到任何字节才断开（不只是 PONG），控制帧排在 DATA 前面。
// - 断线（4.6）：提交 machine.link{offline, lostProcessIds}，lostProcessIds 是这台机器上本机库里 running 的进程记录。
// - 退避（4.7）：5 秒、15 秒、1 分钟，之后每 5 分钟一次；手动连接马上试、重置退避。指纹不对、认证失败、身份变了、
//   服务器不支持不自动重试。
// - link 去抖（4.7）：状态没变不提交；一分钟内来回切的只记最后一次。lostProcessIds 不为空的 offline 马上提交；
//   ready 和不自动重试的几种状态也马上提交（派活、机器页要马上看到）。
// - 关闭（2.8、4.10）：先关 stdin（助手读到 EOF 结束所有进程），最多等 10 秒 ssh 自己退出，再杀掉。
// - 转发（5.2）：助手开的转发通道只在 ready 以后、这条连接的助手报了转发端口时交给 onIngress，别的一律重置。
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import {
  type Channel,
  type CloseReason,
  type HeartbeatOptions,
  type HelperHello,
  isCanonicalPosixPath,
} from "@opendots/remote-helper/protocol";
import type { Machine, MachineFacts, MachineIdentity, MachineLinkState } from "@opendots/contracts";
import {
  BootstrapError,
  findRunError,
  type InstallPayload,
  needsInstall,
  newNonce,
  runInstall,
  runProbe,
  startLine,
} from "./bootstrap.ts";
import { archName, FactError, loginFacts, type ProbeFacts, unsupportedReason, validateHelloFacts } from "./facts.ts";
import { awaitHelperBanner, buildLocalHello, closeReasonText, HandshakeError, isolationOf, LocalMuxSession } from "./mux.ts";
import {
  classifySshFailure,
  spawnSsh,
  sshArgs,
  SshConfigError,
  type SshFailure,
  type SshSpawnOptions,
  type SshTarget,
  StderrTail,
} from "./ssh.ts";

/** 退避重连的间隔（4.7）：5 秒、15 秒、1 分钟，之后每 5 分钟一次。 */
export const BACKOFF_MS: readonly number[] = Object.freeze([5_000, 15_000, 60_000, 300_000]);
/** machine.link 去抖的窗口（4.7）。 */
export const LINK_DEBOUNCE_MS = 60_000;
/** 关闭时等 ssh 自己退出（助手结束所有进程）最多多久（2.8、4.10）。 */
export const SHUTDOWN_GRACE_MS = 10_000;
/**
 * 等助手回 HELLO 最多多久。助手回 HELLO 之前要拿单实例锁（可能要等上一个助手 15 秒再 SIGKILL）、
 * 清理上一次留下的进程（杀了等 10 秒）（4.4），这期间 PONG 照常回，不会被心跳判成断线。
 */
export const HANDSHAKE_TIMEOUT_MS = 120_000;
/** 主连接起来后等握手行最多多久。 */
export const BANNER_TIMEOUT_MS = 60_000;

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

// ---------- link ----------

export interface LinkReport {
  state: MachineLinkState;
  reason: string | null;
  lostProcessIds: string[];
  observedHostKeys: string[] | null;
  observedIdentity: MachineIdentity | null;
}

/** ready 和不自动重试的几种：马上提交，不去抖。 */
const IMMEDIATE_STATES: ReadonlySet<MachineLinkState> = new Set<MachineLinkState>(["ready", "host_key_changed", "auth_failed", "identity_changed", "unsupported"]);

export function linkReport(state: MachineLinkState, reason: string | null = null, extra: Partial<Omit<LinkReport, "state" | "reason">> = {}): LinkReport {
  return { state, reason, lostProcessIds: extra.lostProcessIds ?? [], observedHostKeys: extra.observedHostKeys ?? null, observedIdentity: extra.observedIdentity ?? null };
}

export interface LinkReporterOptions {
  /** 提交 machine.link。被拒绝、出错都由它自己记日志，不抛。 */
  submit: (r: LinkReport) => Promise<void>;
  /** 读模型里现在记的状态（机器已经删了为 null）。 */
  current: () => MachineLinkState | null;
  nowMs: () => number;
  debounceMs?: number;
}

/**
 * machine.link 去抖（4.7）：
 * - 和"最后一次"（还没提交的那条，没有就是读模型里的）状态一样的不提交；
 * - 来回切回读模型里的状态：扔掉还没提交的那条（一分钟内来回切的只记最后一次）；
 * - lostProcessIds 不为空的 offline、ready、不自动重试的状态马上提交（同时扔掉还没提交的）；
 * - 别的：离上次提交超过一分钟就马上提交，不然等到满一分钟再提交最后一条。
 * 提交按顺序一条一条来。
 */
export class LinkReporter {
  private pending: LinkReport | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastCommitAt = Number.NEGATIVE_INFINITY;
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly debounceMs: number;
  private readonly o: LinkReporterOptions;

  constructor(o: LinkReporterOptions) {
    this.o = o;
    this.debounceMs = o.debounceMs ?? LINK_DEBOUNCE_MS;
  }

  report(r: LinkReport, opts: { immediate?: boolean } = {}): void {
    if (this.disposed) return;
    const immediate = opts.immediate === true || r.lostProcessIds.length > 0 || IMMEDIATE_STATES.has(r.state);
    const current = this.o.current();
    const last = this.pending?.state ?? current;
    if (!immediate && r.state === last) return;
    if (!immediate && this.pending !== null && r.state === current) {
      this.cancel();
      return;
    }
    if (immediate) {
      this.cancel();
      // 状态没变、也没有要交代的进程和看到的指纹、身份：不提交
      if (r.state === current && r.lostProcessIds.length === 0 && r.observedHostKeys === null && r.observedIdentity === null && opts.immediate !== true) return;
      this.commit(r);
      return;
    }
    const wait = this.lastCommitAt + this.debounceMs - this.o.nowMs();
    if (wait <= 0) {
      this.cancel();
      this.commit(r);
      return;
    }
    this.pending = r;
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        const p = this.pending;
        this.pending = null;
        if (p !== null && p.state !== this.o.current()) this.commit(p);
      }, wait);
      this.timer.unref?.();
    }
  }

  /** 还没提交的那条马上提交。 */
  flush(): Promise<void> {
    const p = this.pending;
    this.cancel();
    if (p !== null && p.state !== this.o.current()) this.commit(p);
    return this.idle();
  }

  /** 已经开始的提交都做完。 */
  idle(): Promise<void> {
    return this.chain;
  }

  /** 不再提交（还没提交的扔掉）。 */
  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  get pendingState(): MachineLinkState | null {
    return this.pending?.state ?? null;
  }

  private cancel(): void {
    this.pending = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private commit(r: LinkReport): void {
    this.lastCommitAt = this.o.nowMs();
    this.chain = this.chain.then(() => this.o.submit(r)).catch(() => {});
  }
}

// ---------- 传输（ssh 或测试的假传输） ----------

/** 拨通后的传输：握手行之后的字节流、ssh 的 stdin。 */
export interface Transport {
  /** 助手发来的字节（握手行之后）。 */
  input: Readable;
  /** 发给助手的字节。 */
  output: Writable;
  /** 关 stdin（服务器读到 EOF 后清掉进程），最多等 graceMs 让传输自己结束，再杀掉。 */
  end(graceMs: number): Promise<void>;
  /** 马上杀掉。 */
  kill(): void;
  /** 传输结束了（ssh 退出）。 */
  exited: Promise<void>;
  /** 打码后的 stderr 尾巴（写原因、记日志用）。 */
  stderr(): string;
  /** 这次探测到的事实（握手时核对 boot id 和身份、提交 machine.facts）；假传输可以为 null。 */
  probe: ProbeFacts | null;
  /** 传过去的助手版本（helper.mjs 的 sha256），握手时核对。 */
  helperVersion: string;
  /** 传过去的 claude-runner.mjs 的 sha256；没传为 null。 */
  runnerHash: string | null;
}

/** 拨号失败：link 记成什么、要不要自动重试。 */
export class DialError extends Error {
  readonly state: MachineLinkState;
  readonly retry: boolean;
  readonly observedHostKeys: string[] | null;
  constructor(state: MachineLinkState, message: string, opts: { retry: boolean; observedHostKeys?: string[] | null }) {
    super(message);
    this.name = "DialError";
    this.state = state;
    this.retry = opts.retry;
    this.observedHostKeys = opts.observedHostKeys ?? null;
  }
}

export type Dialer = (m: Machine, signal: AbortSignal) => Promise<Transport>;

// ---------- 一台机器的连接 ----------

export type ConnectionStatus = "idle" | "connecting" | "ready" | "backoff" | "stopped";

export interface ConnectionLogger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
}

export interface ConnectionContext {
  machine(id: string): Machine | null;
  instanceId(): string | null;
  /** 这台机器上本机库里 running 的进程记录（4.6 第 1 条的 lostProcessIds）。 */
  runningProcessIds(machineId: string): string[];
  /** 临时目录的保留名单（HELLO 里给，4.4 第 3 步）。 */
  keepTmp(machineId: string): { agents: string[]; runs: string[] };
  submitLink(machineId: string, r: LinkReport): Promise<void>;
  /** 提交 machine.facts。出错自己记日志。 */
  submitFacts(machineId: string, facts: MachineFacts): Promise<void>;
  /** 握手过了、身份对得上（4.4 第 4、5 步：报清理结果）。出错自己记日志。 */
  onReady(machineId: string, hello: HelperHello): Promise<void>;
  /** 断线了（ready 以后），lost 是交代给 core 的进程记录。 */
  onLost?(machineId: string, lost: string[]): void;
  /**
   * 握手、核对都过了，报 ready 之前（P1 复核第 1 条）：等旧连接上还没定下来的 process.started（进程管理器的 settleStarts），
   * 让它们先落库、该补报的 offline 先报上，ready 和清理结果才不会把它们当成"这次连接起的"漏掉。
   * 返回 false（等超时了）：这次不报 ready，按连接失败退避重连（4.7）。这条会话上还没发过请求，助手不删它报的运行记录，
   * 下次握手再报一遍清理结果（4.4），那时它们已经落库，照常确认、放锁。出错只记日志，照常连上。
   */
  beforeReady?(machineId: string): Promise<boolean | void>;
  /** 助手开的转发通道（5.2），remotePort 是这条连接上助手报的转发端口。不给：转发通道一律重置。 */
  onIngress?(machineId: string, ch: Channel, remotePort: number): void;
  dial: Dialer;
  nowMs(): number;
  nowIso(): string;
  log: ConnectionLogger;
  backoffMs?: readonly number[];
  linkDebounceMs?: number;
  handshakeTimeoutMs?: number;
  /** 不给按 3.6 的数字。 */
  heartbeat?: HeartbeatOptions | null;
}

export interface ConnectionEvents {
  ready: [LocalMuxSession];
  lost: [{ reason: string; lostProcessIds: string[] }];
}

/** 能不能连（和 core 的 connectBlocker 一样）：不能的写原因。 */
export function connectBlocker(m: Machine): string | null {
  if (!m.enabled) return `服务器 ${m.name} 已停用`;
  if (m.pendingHostKeys !== null) return `服务器 ${m.name} 的主机指纹等你核对`;
  if (m.hostKeys.length === 0) return `还没拿到服务器 ${m.name} 的主机指纹`;
  if (m.pendingIdentity !== null || m.link.state === "identity_changed") return `服务器 ${m.name} 的身份变了，等你确认`;
  return null;
}

function sameIdentity(a: MachineIdentity, b: MachineIdentity): boolean {
  return a.machineIdHash === b.machineIdHash && a.uid === b.uid;
}

/**
 * 重新检测（2.3）跑出来的探测结果能不能提交（3.5）：要和记下的身份、当前连接握手时助手报的身份和 boot id 对得上，
 * 连着时 home 也不能变。连着时改了别名（指到同一台主机的另一个账号）再点重新检测，事实就会换成另一个账号的，
 * 旧会话上的 HOME、拒绝读取清单都按错的 home 算。对不上返回原因（不提交），对得上返回 null。
 */
export function refreshedFactsProblem(p: Pick<ProbeFacts, "uid" | "machineIdHash" | "bootId" | "home">, o: { identity: MachineIdentity | null; hello: Pick<HelperHello, "identity" | "bootId"> | null; home: string | null }): string | null {
  const probed: MachineIdentity = { machineIdHash: p.machineIdHash, uid: p.uid };
  if (o.identity !== null && !sameIdentity(o.identity, probed)) {
    return "重新检测到的服务器身份（machine-id 或 uid）和记下的不一样：别名可能指到了别的机器或别的账号。没有更新，断开重连后在机器页核对";
  }
  if (o.hello !== null) {
    if (!sameIdentity(o.hello.identity, probed)) return "重新检测到的服务器身份（machine-id 或 uid）和当前连接的不一样：别名可能改过了。没有更新，断开重连后再检测";
    if (o.hello.bootId !== p.bootId) return "重新检测时服务器的 boot id 和当前连接的不一样（服务器重启过）。没有更新，等重新连上后再检测";
    if (o.home !== null && o.home !== p.home) return `重新检测到的 home（${p.home}）和当前连接的（${o.home}）不一样。没有更新，断开重连后再检测`;
  }
  return null;
}

function lastLine(s: string): string {
  const lines = s
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return (lines.at(-1) ?? "").slice(0, 300);
}

export class MachineConnection extends EventEmitter<ConnectionEvents> {
  readonly machineId: string;
  readonly link: LinkReporter;
  private readonly ctx: ConnectionContext;
  private statusValue: ConnectionStatus = "idle";
  private session: LocalMuxSession | null = null;
  private transport: Transport | null = null;
  private helloValue: HelperHello | null = null;
  /** 第几次退避（成功连上后清零）。 */
  private backoffIndex = 0;
  private timer: NodeJS.Timeout | null = null;
  /** 最近一次断线（ready 以后）的原因；补报 offline 时照用。 */
  private lastLostReason: string | null = null;
  /** 每次开始连接、断开都加一；异步做到一半的发现自己过期了就收手。 */
  private generation = 0;
  private abort: AbortController | null = null;
  /** 断了要不要自动重连（你断开、关闭时为 false）。 */
  private auto = true;
  private attempt: Promise<void> = Promise.resolve();

  constructor(machineId: string, ctx: ConnectionContext) {
    super();
    this.machineId = machineId;
    this.ctx = ctx;
    this.link = new LinkReporter({
      submit: (r) => ctx.submitLink(machineId, r),
      current: () => ctx.machine(machineId)?.link.state ?? null,
      nowMs: () => ctx.nowMs(),
      ...(ctx.linkDebounceMs === undefined ? {} : { debounceMs: ctx.linkDebounceMs }),
    });
  }

  get status(): ConnectionStatus {
    return this.statusValue;
  }

  /** 连着的会话（握手过了、身份对得上）；没连着为 null。 */
  get current(): LocalMuxSession | null {
    return this.statusValue === "ready" ? this.session : null;
  }

  /** 当前连接上助手的 HELLO。 */
  get hello(): HelperHello | null {
    return this.statusValue === "ready" ? this.helloValue : null;
  }

  /** 正在进行的这次连接做完（成功、失败都算）。 */
  settled(): Promise<void> {
    return this.attempt;
  }

  /**
   * 连接。manual（机器页的"连接"、确认指纹或身份之后）：马上试、重置退避、恢复自动重连。
   * 已经连着或正在连时什么都不做。
   */
  connect(opts: { manual?: boolean } = {}): void {
    if (this.statusValue === "stopped") return;
    if (opts.manual) {
      this.auto = true;
      this.backoffIndex = 0;
    }
    if (this.statusValue === "ready" || this.statusValue === "connecting") return;
    this.clearTimer();
    const gen = ++this.generation;
    this.abort = new AbortController();
    this.statusValue = "connecting";
    this.attempt = this.run(gen, this.abort.signal).catch((e: unknown) => {
      this.ctx.log.warn("连接服务器出错", { machineId: this.machineId, error: String(e) });
    });
  }

  /** 断开再连（确认身份之后，4.4、3.5）。连着时照断线处理（上面的 Agent 会停下）。 */
  reconnect(): void {
    if (this.statusValue === "stopped") return;
    this.drop("重新连接服务器", { auto: true });
    this.connect({ manual: true });
  }

  /** 你断开（machine.disconnect、停用、删机器）：上面的 Agent 会停下（4.6），之后不自动重连。 */
  async disconnect(reason: string): Promise<void> {
    if (this.statusValue === "stopped") return;
    this.drop(reason, { auto: false });
    await this.link.idle();
  }

  /**
   * OpenDots 正常关闭（2.8、4.10）：关 stdin，助手读到 EOF 结束所有进程，最多等 graceMs，再杀掉 ssh。
   * link 记 offline（没有要交代的进程：Agent 由关闭流程和下次启动的对账处理，进程记录留着等下次连上确认）。
   */
  async shutdown(graceMs = SHUTDOWN_GRACE_MS): Promise<void> {
    if (this.statusValue === "stopped") return;
    const wasUp = this.statusValue === "ready" || this.statusValue === "connecting";
    this.generation++;
    this.auto = false;
    this.clearTimer();
    this.abort?.abort();
    this.statusValue = "stopped";
    const s = this.session;
    const t = this.transport;
    this.session = null;
    this.transport = null;
    this.helloValue = null;
    s?.close({ kind: "closed", message: "OpenDots 正在关闭" });
    if (t !== null) await t.end(graceMs);
    if (wasUp) this.link.report(linkReport("offline", "OpenDots 关闭了"), { immediate: true });
    await this.link.flush();
    this.link.dispose();
  }

  /**
   * 断线时库里还没有、断线之后才登记上的进程（P1 复核第 1 条：process.started 在会话已断之后才被接受）。
   * - 会话还没按断线处理（onClosed 还没跑）：什么都不做，onClosed 读库时会带上它们；
   * - 已经断了、还没重新连上：补报一次 machine.link{offline, lostProcessIds}，马上提交（不去抖，也换掉压着的那条），
   *   core 按 4.6 处理它们的 Agent，重连确认清掉时按 machine_lost 提交；
   * - 已经在新的会话上连上了（正常不会：beforeReady 等不到时不报 ready）：断开、退避重连，core 按 4.6 处理它们的 Agent，
   *   重连后由助手的清理结果确认（4.4；助手上一次报过"没了"的由 registry 记着），确认之前写锁不放；
   * - 已经关了：不报（下次启动照 4.10 处理）。
   */
  reportLateLost(s: LocalMuxSession, processIds: string[]): void {
    if (processIds.length === 0) return;
    if (this.session === s && this.statusValue === "ready") return;
    if (this.statusValue === "stopped") return;
    this.ctx.onLost?.(this.machineId, processIds);
    if (this.statusValue === "ready") {
      // 连着的不是它们的会话，又不能在 ready 时报断线：断开重连，让清理结果来确认（P1 那条，4.4、4.7）
      this.ctx.log.warn("断线之后才登记上的进程，新连接已经连上了：断开重连，确认它们清掉", { machineId: this.machineId, count: processIds.length });
      this.drop("旧连接上起的进程在重新连上以后才登记上，重新连接确认它们已清掉", { auto: this.auto });
      if (this.auto) this.scheduleBackoff();
      return;
    }
    const reason = this.lastLostReason ?? "和服务器的连接断了";
    this.ctx.log.warn("断线之后才登记上的进程，补报断线", { machineId: this.machineId, count: processIds.length });
    this.link.report(linkReport("offline", reason, { lostProcessIds: processIds }), { immediate: true });
  }

  /** 模拟崩溃、删掉连接对象：马上杀掉，不再提交任何东西。 */
  kill(): void {
    this.generation++;
    this.auto = false;
    this.clearTimer();
    this.abort?.abort();
    this.statusValue = "stopped";
    this.session?.close({ kind: "closed", message: "关闭" });
    this.transport?.kill();
    this.session = null;
    this.transport = null;
    this.link.dispose();
  }

  // ---- 内部 ----

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 断开当前的（连着的照断线处理，提交 offline 带上要交代的进程）。 */
  private drop(reason: string, opts: { auto: boolean }): void {
    this.generation++;
    this.auto = opts.auto;
    this.clearTimer();
    this.abort?.abort();
    this.abort = null;
    const wasReady = this.statusValue === "ready";
    const wasConnecting = this.statusValue === "connecting";
    const s = this.session;
    const t = this.transport;
    this.session = null;
    this.transport = null;
    this.helloValue = null;
    this.statusValue = "idle";
    s?.close({ kind: "closed", message: reason });
    if (t !== null) void t.end(0);
    if (wasReady) {
      this.lastLostReason = reason;
      const lost = this.ctx.runningProcessIds(this.machineId);
      this.link.report(linkReport("offline", reason, { lostProcessIds: lost }), { immediate: true });
      this.ctx.onLost?.(this.machineId, lost);
      this.emit("lost", { reason, lostProcessIds: lost });
    } else if (wasConnecting || this.link.pendingState !== null) {
      this.link.report(linkReport("offline", reason), { immediate: true });
    }
  }

  private stale(gen: number): boolean {
    return gen !== this.generation || this.statusValue === "stopped";
  }

  private async run(gen: number, signal: AbortSignal): Promise<void> {
    const m = this.ctx.machine(this.machineId);
    if (m === null) {
      this.statusValue = "idle";
      return;
    }
    const blocker = connectBlocker(m);
    if (blocker !== null) {
      this.ctx.log.info("不连服务器", { machineId: m.id, reason: blocker });
      this.statusValue = "idle";
      return;
    }
    const instanceId = this.ctx.instanceId();
    if (instanceId === null) {
      this.fail(gen, new DialError("offline", "还没有实例编号（先登记一台服务器）", { retry: false }));
      return;
    }
    this.link.report(linkReport("connecting"));

    let t: Transport;
    try {
      t = await this.ctx.dial(m, signal);
    } catch (e) {
      if (!this.stale(gen)) this.fail(gen, e);
      return;
    }
    if (this.stale(gen)) {
      t.kill();
      return;
    }
    this.transport = t;
    const s = new LocalMuxSession({
      input: t.input,
      output: t.output,
      log: (line) => this.ctx.log.warn(line, { machineId: m.id }),
      ...(this.ctx.heartbeat === undefined ? {} : { heartbeat: this.ctx.heartbeat }),
    });
    this.session = s;
    s.mux.on("open", (ch) => this.onOpen(s, ch));
    // ssh 退出了：stdout 也会结束（eof），这里兜底
    void t.exited.then(() => s.close({ kind: "eof" }));
    void s.closed.then((r) => this.onClosed(gen, s, r));

    let hello: HelperHello;
    try {
      hello = await s.handshake(
        buildLocalHello({ instanceId, settings: m.settings, claudeRunnerHash: t.runnerHash, keepTmp: this.ctx.keepTmp(m.id) }),
        this.ctx.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
      );
    } catch (e) {
      if (this.stale(gen)) return;
      const tail = lastLine(t.stderr());
      const msg = e instanceof HandshakeError ? e.message : String(e);
      this.fail(gen, new DialError("offline", tail ? `${msg}（${tail}）` : msg, { retry: true }));
      return;
    }
    if (this.stale(gen)) return;

    // 事实校验（3.5）：一项不合格就是 unsupported，不退回默认值，不自动重试
    try {
      validateHelloFacts(hello, t.helperVersion);
      if (t.probe !== null) {
        if (hello.bootId !== t.probe.bootId) throw new FactError("bootId", "助手报的 boot id 和探测时的不一样");
        if (hello.identity.machineIdHash !== t.probe.machineIdHash || hello.identity.uid !== t.probe.uid) {
          throw new FactError("identity", "助手报的身份和探测时的不一样");
        }
      }
    } catch (e) {
      if (e instanceof FactError) {
        this.fail(gen, new DialError("unsupported", e.message, { retry: false }));
        return;
      }
      throw e;
    }

    // 身份（3.5）：对不上的不认这次的清理结果、不放锁、不派活，等你确认
    const now = this.ctx.machine(this.machineId);
    if (now === null) {
      this.drop("服务器已经删了", { auto: false });
      return;
    }
    if (now.identity !== null && !sameIdentity(now.identity, hello.identity)) {
      const reason = "服务器的身份变了（machine-id 或 uid 和上次不一样：服务器重装了、别名指到了别的机器，或者换了账号）。请在机器页核对后确认";
      this.fail(gen, new DialError("identity_changed", reason, { retry: false }), { observedIdentity: hello.identity });
      return;
    }

    // 沙箱的结果每次连上都清掉、当"还没探测完"（连上、清理完以后马上重新探测，8.3）：上次的结果不一定还对（服务器上的
    // bubblewrap 可能卸了、换了配置），core 在探测完之前不派这台机器上的 Codex，监工也不开它的会话（N1 复核第 1 条）
    if (t.probe !== null) {
      await this.ctx.submitFacts(m.id, { ...toMachineFacts(t.probe, { isolation: isolationOf(hello.isolation), probedAt: this.ctx.nowIso() }), sandbox: null });
    }
    if (this.stale(gen)) return;
    if (this.ctx.beforeReady && !s.isClosed) {
      const settled = await this.ctx.beforeReady(m.id).catch((e: unknown) => this.ctx.log.warn("等旧连接上的进程登记出错", { machineId: m.id, error: String(e) }));
      if (this.stale(gen)) return;
      if (settled === false) {
        // 旧连接上起的进程还没登记完（P1 那条）：现在报 ready 的话，清理结果认不了它们，以后也没人确认。退避重连，下次握手再报
        this.fail(gen, new DialError("offline", "旧连接上起的进程还没登记完，过一会儿重新连接（确认清掉之前写锁不放）", { retry: true }));
        return;
      }
    }
    // 还没 ready 时会话断了：onClosed 不管（只管 ready 以后的），这里按连接失败处理、排退避，不然一直停在 connecting
    if (s.isClosed) {
      this.fail(gen, new DialError("offline", "握手之后、连上之前和服务器的连接断了", { retry: true }));
      return;
    }
    this.helloValue = hello;
    this.statusValue = "ready";
    this.backoffIndex = 0;
    this.link.report(linkReport("ready", null, { observedIdentity: hello.identity }), { immediate: true });
    this.ctx.log.info("服务器连上了", { machineId: m.id, isolation: hello.isolation });
    await this.ctx.onReady(m.id, hello);
    if (this.stale(gen) || s.isClosed) return;
    this.emit("ready", s);
  }

  /** 助手开了一个转发通道（5.2）：这条连接 ready 了、报了转发端口才收，别的重置（助手那头的 TCP 连接跟着断）。 */
  private onOpen(s: LocalMuxSession, ch: Channel): void {
    const port = this.session === s && this.statusValue === "ready" ? (this.helloValue?.forwardPort ?? null) : null;
    if (port === null || this.ctx.onIngress === undefined) {
      ch.reset(port === null ? "连接还没准备好，不收转发" : "本机不收转发");
      return;
    }
    try {
      this.ctx.onIngress(this.machineId, ch, port);
    } catch (e) {
      this.ctx.log.warn("收转发通道出错", { machineId: this.machineId, error: String(e) });
      ch.reset("本机收转发出错");
    }
  }

  /** 连接失败（还没 ready）：报 link，要重试的排退避。 */
  private fail(gen: number, e: unknown, extra: { observedIdentity?: MachineIdentity } = {}): void {
    if (this.stale(gen)) return;
    const d = e instanceof DialError ? e : new DialError("offline", e instanceof Error ? e.message : String(e), { retry: true });
    const s = this.session;
    const t = this.transport;
    this.session = null;
    this.transport = null;
    this.helloValue = null;
    s?.close({ kind: "closed", message: "连接失败" });
    if (t !== null) void t.end(0);
    this.ctx.log.warn("连不上服务器", { machineId: this.machineId, state: d.state, reason: d.message });
    this.link.report(linkReport(d.state, d.message, { observedHostKeys: d.observedHostKeys, ...(extra.observedIdentity ? { observedIdentity: extra.observedIdentity } : {}) }));
    this.statusValue = "idle";
    if (d.retry && this.auto) this.scheduleBackoff();
  }

  /** 会话断了。ready 以后的才是"断线"（4.6）；握手中的由握手那一步处理。 */
  private onClosed(gen: number, s: LocalMuxSession, r: CloseReason): void {
    if (this.stale(gen) || this.session !== s || this.statusValue !== "ready") return;
    const t = this.transport;
    this.session = null;
    this.transport = null;
    this.helloValue = null;
    this.statusValue = "idle";
    if (t !== null) void t.end(0);
    const tail = t === null ? "" : lastLine(t.stderr());
    const reason = `${closeReasonText(r)}${tail && r.kind === "eof" ? `（${tail}）` : ""}`;
    this.lastLostReason = reason;
    const lost = this.ctx.runningProcessIds(this.machineId);
    this.ctx.log.warn("和服务器的连接断了", { machineId: this.machineId, reason, lost: lost.length });
    this.link.report(linkReport("offline", reason, { lostProcessIds: lost }));
    this.ctx.onLost?.(this.machineId, lost);
    this.emit("lost", { reason, lostProcessIds: lost });
    if (this.auto) this.scheduleBackoff();
  }

  private scheduleBackoff(): void {
    if (this.statusValue === "stopped") return;
    const table = this.ctx.backoffMs ?? BACKOFF_MS;
    const delay = table[Math.min(this.backoffIndex, table.length - 1)] ?? 300_000;
    this.backoffIndex++;
    this.statusValue = "backoff";
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.statusValue !== "backoff") return;
      this.statusValue = "idle";
      this.connect();
    }, delay);
    this.timer.unref?.();
  }
}

// ---------- 事实：探测的结果 → 合同里的 MachineFacts ----------

/** 探测（3.5，已逐项核对）→ machine.facts 的内容。环境变量只有 PATH、HOME、USER、SHELL、LANG 的值和 CODEX_HOME（realpath 过的路径），代理只有打码后的主机。 */
export function toMachineFacts(p: ProbeFacts, o: { isolation: MachineFacts["isolation"]; probedAt: string }): MachineFacts {
  const prog = (name: keyof ProbeFacts["programs"]): MachineFacts["programs"]["node"] => {
    const f = p.programs[name];
    return f.path === null ? null : { path: f.path, version: f.version };
  };
  const proxyHost = (name: string): string | null => {
    const hit = p.proxies.find((x) => x.name.toLowerCase() === name && x.host !== null && x.host !== "");
    return hit?.host ?? null;
  };
  const env: MachineFacts["env"] = { HOME: p.home, PATH: p.env.path, names: [...p.env.names].slice(0, 512) };
  if (p.env.user !== null) env.USER = p.env.user;
  if (p.env.shell !== null) env.SHELL = p.env.shell;
  if (p.env.lang !== null) env.LANG = p.env.lang;
  return {
    probedAt: o.probedAt,
    os: p.kernel.toLowerCase(),
    arch: archName(p.arch) ?? p.arch,
    libc: p.libc,
    distro: {
      id: p.osRelease.id === null ? null : p.osRelease.id.slice(0, 64),
      idLike: p.osRelease.idLike.slice(0, 16).map((s) => s.slice(0, 64)),
      prettyName: p.osRelease.prettyName === null ? null : p.osRelease.prettyName.slice(0, 200),
    },
    uid: p.uid,
    home: p.home,
    shell: p.env.shell !== null && isCanonicalPosixPath(p.env.shell) ? p.env.shell : null,
    bootId: p.bootId,
    machineIdHash: p.machineIdHash,
    programs: { node: prog("node"), npm: prog("npm"), git: prog("git"), codex: prog("codex"), claude: prog("claude"), bwrap: prog("bwrap") },
    codexHome: p.codexHome,
    claudeSdk: p.claudeSdk,
    logins: loginFacts(p),
    systemdUser: p.systemd.user,
    cgroupV2: p.cgroupV2,
    isolation: o.isolation,
    sandbox: null,
    diskFreeBytes: p.diskFreeKiB === null ? null : p.diskFreeKiB * 1024,
    env,
    proxy: {
      https: proxyHost("https_proxy"),
      http: proxyHost("http_proxy"),
      all: proxyHost("all_proxy"),
      noProxySet: p.proxies.some((x) => x.name.toLowerCase() === "no_proxy"),
    },
  };
}

// ---------- ssh 拨号 ----------

export interface SshDialerOptions extends SshSpawnOptions {
  /** OpenDots 自己的 known_hosts（`<数据目录>/remote/known_hosts`）。 */
  knownHostsPath: string;
  /** ssh 程序的绝对路径（resolveSshProgram）；找不到抛 SshConfigError。每次拨号都问一次。 */
  sshProgram: () => string;
  instanceId: () => string | null;
  /** 要传过去的 helper.mjs、claude-runner.mjs。读不到抛错（不自动重试）。 */
  payload: () => Promise<InstallPayload>;
  /** 把你确认过的指纹对应的密钥写进正式的 known_hosts；对不上（本机没有这些密钥）返回 false。 */
  ensureKnownHosts: (m: Machine) => Promise<boolean>;
  /** 主机指纹变了：重新拿一次新的指纹（存起来等你确认），返回指纹；拿不到为 null。 */
  fetchChangedKeys: (m: Machine, target: SshTarget) => Promise<string[] | null>;
  redact?: (s: string) => string;
  /** 探测时检查 codex 登录状态用的 CODEX_HOME（这台机器的 Codex 条目的 remote.configDir）；不给、为 null 用默认的 ~/.codex。 */
  codexHome?: (m: Machine) => string | null;
  log: ConnectionLogger;
  probeTimeoutMs?: number;
  installTimeoutMs?: number;
  bannerTimeoutMs?: number;
}

/** ssh 失败（退出码 255）按 stderr 判断原因（4.7：指纹不对、认证失败不自动重试）。 */
async function sshDialError(failure: SshFailure, stderr: string, what: string, m: Machine, target: SshTarget, o: SshDialerOptions): Promise<DialError> {
  const tail = lastLine(stderr);
  switch (failure) {
    case "host_key_changed":
    case "host_key_unknown": {
      const fps = await o.fetchChangedKeys(m, target).catch(() => null);
      return new DialError("host_key_changed", `服务器 ${m.name} 的主机指纹和你确认过的不一样，请在机器页核对新指纹`, { retry: false, observedHostKeys: fps });
    }
    case "auth_failed":
      return new DialError("auth_failed", `ssh 认证失败（${tail || "Permission denied"}）：检查 ~/.ssh/config 里这个别名的用户、密钥，处理好后点"连接"`, { retry: false });
    case "unreachable":
      return new DialError("offline", `${what}时连不上服务器：${tail}`, { retry: true });
    case "other":
      return new DialError("offline", `${what}时 ssh 失败：${tail || "原因不明"}`, { retry: true });
  }
}

async function bootstrapDialError(e: unknown, m: Machine, target: SshTarget, o: SshDialerOptions): Promise<DialError> {
  if (!(e instanceof BootstrapError)) return new DialError("offline", e instanceof Error ? e.message : String(e), { retry: true });
  switch (e.kind) {
    case "ssh":
      return sshDialError(e.sshFailure ?? "other", e.message, "探测", m, target, o);
    case "timeout":
      return new DialError("offline", e.message, { retry: true });
    case "facts":
      return new DialError("unsupported", e.message, { retry: false });
    case "script":
      return new DialError("unsupported", e.message, { retry: false });
    case "output":
      return new DialError("offline", e.message, { retry: true });
  }
}

/**
 * 用 ssh 拨号（3.5）：探测（`sh -s`）→ 需要时安装（`sh -s`）→ 主连接（`sh .opendots-remote/run.sh`），
 * 写 START 行，在 stdout 的前 64 KiB 里找握手行。握手行前面的输出记日志后丢掉。
 */
export function createSshDialer(o: SshDialerOptions): Dialer {
  const spawnOpts: SshSpawnOptions = {
    platform: o.platform,
    hostEnv: o.hostEnv,
    ...(o.odjob ? { odjob: o.odjob } : {}),
    ...(o.dataDir ? { dataDir: o.dataDir } : {}),
    ...(o.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: o.handshakeTimeoutMs }),
  };
  const runOpts = { ...spawnOpts, ...(o.redact ? { redact: o.redact } : {}) };
  return async (m, signal) => {
    const instanceId = o.instanceId();
    if (instanceId === null || !/^[0-9a-f]{32}$/.test(instanceId)) throw new DialError("offline", "实例编号不合格", { retry: false });
    let target: SshTarget;
    try {
      target = { program: o.sshProgram(), alias: m.sshAlias, port: m.port, machineId: m.id, knownHostsPath: o.knownHostsPath, platform: o.platform };
      sshArgs(target, "main");
    } catch (e) {
      if (e instanceof SshConfigError) throw new DialError("offline", e.message, { retry: false });
      throw e;
    }
    if (!(await o.ensureKnownHosts(m))) {
      throw new DialError("offline", `本机的 known_hosts 里没有服务器 ${m.name} 已确认的主机密钥，请在机器页重新拿指纹`, { retry: false });
    }
    let payload: InstallPayload;
    try {
      payload = await o.payload();
    } catch (e) {
      throw new DialError("offline", `找不到要传到服务器上的助手：${e instanceof Error ? e.message : String(e)}`, { retry: false });
    }
    const helperVersion = sha256(payload.helper);
    const runnerHash = payload.runner === null ? null : sha256(payload.runner);
    const aborted = (): void => {
      if (signal.aborted) throw new DialError("offline", "连接被取消了", { retry: false });
    };

    let probe: ProbeFacts;
    try {
      probe = await runProbe(
        target,
        { nonce: newNonce(), instanceId, helperVersion, runnerHash, settings: m.settings.paths, codexHome: o.codexHome?.(m) ?? null },
        { ...runOpts, ...(o.probeTimeoutMs === undefined ? {} : { timeoutMs: o.probeTimeoutMs }) },
      );
    } catch (e) {
      throw await bootstrapDialError(e, m, target, o);
    }
    aborted();
    const why = unsupportedReason(probe);
    if (why !== null) throw new DialError("unsupported", why, { retry: false });
    if (needsInstall(probe)) {
      try {
        await runInstall(target, payload, { ...runOpts, ...(o.installTimeoutMs === undefined ? {} : { timeoutMs: o.installTimeoutMs }) });
      } catch (e) {
        throw await bootstrapDialError(e, m, target, o);
      }
      aborted();
    }
    const nodeLink = probe.nodeLink;
    if (nodeLink === null) throw new DialError("unsupported", "服务器上没建好 node 链接", { retry: false });

    const nonce = randomBytes(16).toString("hex");
    const ssh = await spawnSsh(target.program, sshArgs(target, "main"), spawnOpts);
    const errTail = new StderrTail();
    ssh.stderr.on("data", (c: Buffer) => errTail.push(c));
    ssh.stdin.on("error", () => {});
    const stderr = (): string => errTail.text(o.redact);
    let exitInfo: { code: number | null; signal: string | null } | null = null;
    const exited = ssh.exited.then((r) => {
      exitInfo = r;
    });
    const kill = (): void => {
      if (exitInfo === null) ssh.child.kill("SIGKILL");
    };
    const onAbort = (): void => kill();
    signal.addEventListener("abort", onAbort, { once: true });
    ssh.stdin.write(startLine({ instanceId, helperVersion, nodePath: nodeLink.path, nonce }));
    const banner = await awaitHelperBanner(ssh.stdout, nonce, { timeoutMs: o.bannerTimeoutMs ?? BANNER_TIMEOUT_MS });
    signal.removeEventListener("abort", onAbort);
    if (banner.discarded.length > 0) {
      const text = (o.redact ?? ((s: string) => s))(banner.discarded.toString("utf8")).slice(0, 2000);
      o.log.info("握手行前面的输出（丢掉）", { machineId: m.id, bytes: banner.discarded.length, text });
    }
    if (banner.kind !== "found") {
      kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000).unref())]);
      if (signal.aborted) throw new DialError("offline", "连接被取消了", { retry: false });
      const runErr = findRunError(banner.discarded);
      if (runErr !== null) throw new DialError("offline", `服务器上的 run.sh 拒绝启动助手（${runErr}）`, { retry: true });
      if (banner.kind === "overflow") throw new DialError("offline", "服务器在前 64 KiB 的输出里没有助手的握手行", { retry: true });
      if (banner.kind === "timeout") throw new DialError("offline", "等助手的握手行超时", { retry: true });
      const info = exitInfo as { code: number | null } | null;
      if (info?.code === 255) throw await sshDialError(classifySshFailure(255, stderr()), stderr(), "连接", m, target, o);
      throw new DialError("offline", `助手没启动起来${lastLine(stderr()) ? `：${lastLine(stderr())}` : ""}`, { retry: true });
    }
    return {
      input: banner.frames,
      output: ssh.stdin,
      exited,
      stderr,
      probe,
      helperVersion,
      runnerHash,
      kill,
      end: async (graceMs) => {
        try {
          ssh.stdin.end();
        } catch {
          // 已经关了
        }
        if (exitInfo === null && graceMs > 0) await Promise.race([exited, new Promise((r) => setTimeout(r, graceMs).unref())]);
        kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 2000).unref())]);
      },
    };
  };
}
