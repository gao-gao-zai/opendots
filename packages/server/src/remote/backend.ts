// SPDX-License-Identifier: GPL-3.0-or-later
// 远端进程（m7-spec 3.2、4.2、4.6、4.9、12.4）：RemoteProcessManager 实现 ProcessManager，spawn 经助手的 proc.spawn。
//
// - 不经本机的 resolveArgv、windowsJoin、selectBackend：命令由助手在服务器上按 posix、按给子进程的 PATH 解析（3.2）。
//   commandLine 用助手解析出来的绝对路径按 posix 拼（服务器是 Linux，和本机平台无关）。
// - 进程记录的 container 写成 `remote:<机器编号>:<boot id>:<助手里的容器>`（4.2、12.4 第 2 条）；不是 remote: 的记录这里一律抛错（12.4 第 3 条）。
// - 输出：proc.spawn 时开三个奇数通道（stdin、stdout、stderr）。stdout、stderr 本机只读不写（一开始就 end 自己的写端），
//   stdin 本机写、助手只读（助手一开始就 END 它那头的写端，本机读空就行）。
// - 退出（4.9 第 1 行）：助手发 `proc.exited`（进程树确认结束、输出都发完）→ 本机提交 process.exited → 接受了发 `proc.forget`。
// - 断线（4.6 第 6 条）：连接断了时还没收到 proc.exited 的进程，ManagedChild.exited 马上结束、带 `lost: true`，
//   但库里的 process.exited 不提交（进程记录照旧 running，写锁不放），等重连后助手报清理结果（4.4，registry.ts 提交）。
//   结束之前先等这台机器的 machine.link 提交完：core 先按 4.6 处理 Agent，驱动、监工后收尾，不抢在断线前面。
// - 起进程和断线撞在一起（P1 复核第 1 条）：助手回了 proc.spawn 成功、process.started 还在总线上排着时连接断了，
//   连接管理断线时从库里读不到这条记录（lostProcessIds 里没有它，offline 还可能被去抖压着）。这里在 process.started 被接受后
//   看到会话已断，就让连接管理补报一次 offline（带上这个编号、马上提交，lateLost），再按断线收尾；
//   连接管理重连时先等这些还没定下来的 process.started（settleStarts），再报 ready、读库里的 running 报清理结果。
// - 助手不可信（14.4）：proc.spawn 的结果有 schema（RpcClient 校验），boot id 还要和握手时的一样；proc.exited 按 schema 校验，
//   不合格按协议错误断开。
//
// 这里不碰本机的 fs、child_process、path（12.4 第 5 条）。
import type { Command, CommandBody, CommandOutcome, ManagedChild, ManagedExit, ManagedProcess, ProcessOwnerKind, SpawnSpec, TerminateReason } from "@opendots/contracts";
import { ids as cmdIds, isRemoteProcessContainer, remoteProcessContainer } from "@opendots/contracts";
import {
  type Channel,
  ConnectionClosedError,
  type Evt,
  type ProcKind,
  procExitedEvtSchema,
  type ProcSpawnParams,
  type ProcSpawnResult,
  ProtocolError,
  RemoteOpError,
} from "@opendots/remote-helper/protocol";
import type { Logger } from "../process/api.ts";
import { OutputFanout } from "../process/output.ts";
import { posixJoin } from "../process/quote.ts";
import type { Clock, CommandSink, IdGen } from "../types.ts";
import { MachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";
import { assertNoLocalSecrets, LocalSecretInRemoteSpawnError, type LocalSecret } from "./tripwire.ts";

/** 助手那头 proc.terminate 最多等多久确认整棵树没了（4.3 的 10 秒）。 */
export const REMOTE_TERMINATE_TIMEOUT_MS = 10_000;
/** 断线后等 machine.link 提交完最多多久，再让 ManagedChild.exited 结束（lost）。 */
const LINK_SETTLE_TIMEOUT_MS = 5_000;
/** 重连时等旧连接上还没定下来的 process.started 最多多久（settleStarts）。 */
export const START_SETTLE_TIMEOUT_MS = 10_000;

export interface RemoteProcessManagerDeps {
  sink: CommandSink;
  ids: IdGen;
  clock: Clock;
  logger?: Logger;
  /** 这台机器现在连着的会话（握手过了、身份对得上）；没连着为 null。 */
  session(machineId: string): LocalMuxSession | null;
  /**
   * 断线时连接管理提交 machine.link{offline, lostProcessIds} 的那一串做完（4.6）。不给就不等。
   * 出错、超时都不影响（只是顺序）。
   */
  linkSettled?(machineId: string): Promise<void>;
  /**
   * process.started 在会话已断之后才被接受（P1 复核第 1 条）：连接管理断线时库里还没有这条记录，要补报一次
   * machine.link{offline, lostProcessIds}（马上提交，不去抖），core 才会按 4.6 处理它的 Agent、照旧不放写锁；
   * 重连确认清掉时也按 machine_lost 提交。同步调用（补报排进 link 的提交链，linkSettled 会等到它）。
   */
  lateLost?(machineId: string, session: LocalMuxSession, processIds: string[]): void;
  /**
   * 本机密钥库里的密钥（m7-spec 8.4 的绊线）：本机拼的命令、参数、环境变量里出现其中任何一个的值，拒绝启动。
   * 不给就不查（测试）。
   */
  localSecrets?(): Iterable<LocalSecret>;
  /** 收到 proc.exited 以后，最多再等多久让 stdout、stderr 的通道发完（毫秒）。 */
  streamCloseTimeoutMs?: number;
  /** proc.terminate 的 timeoutMs。 */
  terminateTimeoutMs?: number;
}

/** 助手报的错误（proc.spawn 失败）。code 是助手的错误码（command_not_found、spawn_failed……）。 */
export class RemoteSpawnError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    // 命令找不到时和本机的 resolveCommand 同名（监工按它判断"程序不在了"，m4-spec 7.1）
    this.name = code === "command_not_found" ? "CommandNotFoundError" : "RemoteSpawnError";
    this.code = code;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function delay(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

/** 进程记录的所有者 → 助手运行记录的 kind（4.2）。Dot 的进程只在本机跑（Dot 在本机，3.1）。 */
export function procKindOf(owner: ProcessOwnerKind): ProcKind {
  switch (owner) {
    case "agent":
      return "agent";
    case "check_run":
    case "workspace":
      return "check";
    case "runtime":
      return "probe";
    case "dot":
      throw new Error("Dot 的进程只在本机跑，不起到服务器上");
  }
}

interface Entry {
  processId: string;
  machineId: string;
  ownerKind: ProcessOwnerKind;
  ownerId: string;
  agentId: string | null;
  session: LocalMuxSession;
  channels: [Channel, Channel, Channel];
  /** stdout、stderr 都发完（END）或者关了。 */
  streamsEnded: Promise<void>;
  /** process.started 已被接受。 */
  started: boolean;
  /** 起进程这一步定下来了（process.started 被接受，或者没起成、没登记上）。 */
  startDecided: Deferred<void>;
  /** 收到的 proc.exited（进程树确认结束）。 */
  exit: { code: number | null; signal: string | null } | null;
  exitSeen: Deferred<void>;
  terminateReason: TerminateReason | null;
  /** ManagedChild.exited 已经结束（正常退出或 lost）。 */
  done: boolean;
  /** 随连接断了（进程树没确认结束）。 */
  lost: boolean;
  exited: Deferred<ManagedExit>;
  /** 这一条彻底处理完（启动失败、确认退出并提交了 process.exited、或者随连接断了）。 */
  settled: Deferred<void>;
}

interface SessionState {
  entries: Map<string, Entry>;
  off: () => void;
}

function channelDone(ch: Channel): Promise<void> {
  return new Promise((r) => {
    if (ch.readableEnded || ch.destroyed) {
      r();
      return;
    }
    ch.once("end", () => r());
    ch.once("close", () => r());
  });
}

export class RemoteProcessManager {
  private readonly deps: RemoteProcessManagerDeps;
  private readonly logger: Logger;
  private readonly sessions = new Map<LocalMuxSession, SessionState>();
  /** 所有还没处理完的（按进程记录编号）。 */
  private readonly all = new Map<string, Entry>();

  constructor(deps: RemoteProcessManagerDeps) {
    this.deps = deps;
    this.logger = deps.logger ?? { warn: () => {}, error: () => {} };
  }

  /** 这个进程是不是这里起的、还没处理完。 */
  has(processId: string): boolean {
    return this.all.has(processId);
  }

  /** 这台机器上这里起的、还没处理完的进程记录编号。 */
  liveProcessIds(machineId: string): string[] {
    return [...this.all.values()].filter((e) => e.machineId === machineId && e.started).map((e) => e.processId);
  }

  /** 在这条会话上起的、还没处理完的进程记录编号（包括还在起的）。重连报清理结果时排除"这次连接起的"（4.4 第 5 步）。 */
  sessionProcessIds(session: LocalMuxSession): string[] {
    return [...(this.sessions.get(session)?.entries.keys() ?? [])];
  }

  /**
   * 等这台机器的旧连接（已经断了的会话）上还没定下来的 process.started（P1 复核第 1 条）：连接管理重连时在报 ready、
   * 读库里的 running 报清理结果之前调。最多等 timeoutMs；出错不抛。返回是不是都定下来了：超时返回 false，
   * 连接管理这次不报 ready，按连接失败退避重连（4.7），下次握手时助手再报一遍清理结果（4.4）。
   */
  async settleStarts(machineId: string, timeoutMs = START_SETTLE_TIMEOUT_MS): Promise<boolean> {
    const waiting = [...this.all.values()].filter((e) => e.machineId === machineId && !e.started && e.session.isClosed).map((e) => e.startDecided.promise);
    if (waiting.length === 0) return true;
    return Promise.race([Promise.all(waiting).then(() => true), delay(timeoutMs).then(() => false)]);
  }

  async spawn(spec: SpawnSpec): Promise<ManagedChild> {
    if (spec.extraEmptyPipes && spec.extraEmptyPipes.count > 0) {
      throw new Error("远端进程后端不支持 extraEmptyPipes");
    }
    if (spec.machine.kind !== "remote") throw new Error("RemoteProcessManager 只起服务器上的进程");
    const machineId = spec.machine.machineId;
    const kind = procKindOf(spec.owner.kind);
    // 绊线（8.4）：只查本机拼的部分；助手从登录环境填的值不经这里
    try {
      assertNoLocalSecrets(spec, this.deps.localSecrets?.() ?? []);
    } catch (e) {
      if (e instanceof LocalSecretInRemoteSpawnError) {
        this.logger.error("远端启动参数里混进了本机密钥", { machineId, owner: `${spec.owner.kind}:${spec.owner.id}`, secrets: [...e.secretNames] });
      }
      throw e;
    }
    const inheritEnv = spec.machine.inheritEnv;
    const session = this.deps.session(machineId);
    if (session === null || session.isClosed) throw new MachineUnavailableError(machineId);
    const bootId = session.hello.bootId;
    const state = this.stateOf(session);
    const processId = this.deps.ids.newId("process");

    const opened: Channel[] = [];
    try {
      for (let i = 0; i < 3; i++) opened.push(session.mux.openChannel());
    } catch (e) {
      for (const c of opened) c.destroy();
      if (e instanceof ConnectionClosedError) throw new MachineUnavailableError(machineId);
      throw new Error(`服务器 ${machineId} 上开不了新的进程通道：${errText(e)}`);
    }
    const channels = opened as [Channel, Channel, Channel];
    const [cin, cout, cerr] = channels;
    const onListenerError = (e: unknown) => this.logger.error("输出监听器出错", { processId, error: errText(e) });
    const out = new OutputFanout({ onListenerError });
    const err = new OutputFanout({ onListenerError });
    // 助手一收到 proc.spawn 就把子进程的输出往通道里写（可能比 RES 先到），先接上
    out.attach(cout);
    err.attach(cerr);
    cin.on("error", () => {});
    // 助手一开始就 END 了 stdin 通道它那头的写端：读空
    cin.resume();
    const entry: Entry = {
      processId,
      machineId,
      ownerKind: spec.owner.kind,
      ownerId: spec.owner.id,
      agentId: spec.agentId,
      session,
      channels,
      streamsEnded: Promise.all([channelDone(cout), channelDone(cerr)]).then(() => {}),
      started: false,
      startDecided: deferred<void>(),
      exit: null,
      exitSeen: deferred<void>(),
      terminateReason: null,
      done: false,
      lost: false,
      exited: deferred<ManagedExit>(),
      settled: deferred<void>(),
    };
    state.entries.set(processId, entry);
    this.all.set(processId, entry);
    const drop = (): void => {
      state.entries.delete(processId);
      this.all.delete(processId);
      for (const c of channels) c.destroy();
      entry.startDecided.resolve();
      entry.settled.resolve();
    };

    const params: ProcSpawnParams = {
      processId,
      kind,
      command: spec.command,
      args: [...spec.args],
      cwd: spec.cwd,
      env: { ...spec.env },
      stdio: { stdin: cin.id, stdout: cout.id, stderr: cerr.id },
      scratch: null,
      // 6.6：助手到点自己杀（兜底；本机照旧计时）
      ...(spec.deadlineMs !== undefined ? { deadlineMs: Math.max(1, Math.ceil(spec.deadlineMs)) } : {}),
      // 要继承的服务器环境变量（3.5、8.2、9.1）：只发名字和前缀，值由助手填
      inherit: inheritEnv && (inheritEnv.names.length > 0 || inheritEnv.prefixes.length > 0) ? { names: [...new Set(inheritEnv.names)], prefixes: [...new Set(inheritEnv.prefixes)] } : null,
      // 服务器上的 claude-runner：助手起之前核对文件的哈希（8.2）
      ...(spec.machine.kind === "remote" && spec.machine.claudeRunner === true ? { claudeRunner: true as const } : {}),
    };
    let r: ProcSpawnResult;
    try {
      r = (await session.request("proc.spawn", params)) as ProcSpawnResult;
    } catch (e) {
      drop();
      if (e instanceof ConnectionClosedError) throw new MachineUnavailableError(machineId, `和服务器 ${machineId} 的连接断了，进程没起来`);
      if (e instanceof RemoteOpError) throw new RemoteSpawnError(e.code, `服务器上起不了 ${spec.command}：${e.message}`);
      throw e;
    }
    for (const c of channels) c.establish();
    // stdout、stderr 本机不写：发 END（对方读到 END 才能收掉通道）
    cout.end();
    cerr.end();

    let container: string;
    try {
      if (r.bootId !== bootId) throw new Error(`助手报的 boot id ${r.bootId} 和握手时的 ${bootId} 不一样`);
      container = remoteProcessContainer(machineId, r.bootId, r.container);
    } catch (e) {
      this.logger.error("服务器报的进程信息不对，结束这个进程", { processId, machineId, error: errText(e) });
      await this.killUnregistered(entry);
      drop();
      throw new Error(`服务器报的进程信息不对：${errText(e)}`);
    }

    let outcome: CommandOutcome;
    try {
      outcome = await this.submit(cmdIds.processStarted(processId), {
        type: "process.started",
        payload: {
          processId,
          ownerKind: spec.owner.kind,
          ownerId: spec.owner.id,
          agentId: spec.agentId,
          generation: spec.generation,
          pid: r.pid,
          startedAtOs: r.startedAtOs,
          commandLine: posixJoin([r.file, ...spec.args]),
          container,
          machineId,
        },
      });
    } catch (e) {
      outcome = { status: "rejected", commandId: cmdIds.processStarted(processId), code: "internal", message: errText(e), duplicate: false };
    }
    if (outcome.status !== "accepted") {
      // 没登记上的进程以后没法认领、清理，不能留着（和本机一样）
      await this.killUnregistered(entry);
      drop();
      throw new Error(`process.started 没有被接受：${outcome.message}`);
    }
    entry.started = true;
    if (session.isClosed && entry.exit === null) {
      // 连接在登记之前就断了：连接管理断线时库里还没有这条记录，补报一次 offline（排在 lost 等的 link 提交链上）
      try {
        this.deps.lateLost?.(machineId, session, [processId]);
      } catch (e) {
        this.logger.error("补报断线时丢掉的进程失败", { processId, machineId, error: errText(e) });
      }
    }
    entry.startDecided.resolve();
    if (entry.exit !== null) void this.finish(entry);
    else if (session.isClosed) void this.lost(entry);
    else if (entry.terminateReason !== null) void this.requestTerminate(entry).catch((e: unknown) => this.logger.warn("结束服务器上的进程失败", { processId, error: errText(e) }));

    let stdinClosed = false;
    return {
      processId,
      pid: r.pid,
      write(data: string) {
        if (stdinClosed || entry.done || entry.exit !== null || cin.destroyed || cin.writableEnded) return;
        cin.write(data);
      },
      closeStdin() {
        if (stdinClosed) return;
        stdinClosed = true;
        if (!cin.destroyed && !cin.writableEnded) cin.end();
      },
      onStdout: (l) => out.add(l),
      onStderr: (l) => err.add(l),
      exited: entry.exited.promise,
    };
  }

  /** 结束整棵进程树（经助手），等确认结束、提交了 process.exited 后返回；连接断了就等它按断线收尾（lost）。 */
  async terminate(processId: string, reason: TerminateReason): Promise<void> {
    const e = this.all.get(processId);
    if (!e) return;
    if (e.exit === null && e.terminateReason === null) e.terminateReason = reason;
    // 还在起：起好、登记上以后由 spawn 发 proc.terminate
    if (e.started && !e.done && e.exit === null) await this.requestTerminate(e);
    await e.settled.promise;
  }

  async terminateOwner(ownerKind: ProcessOwnerKind, ownerId: string, reason: TerminateReason): Promise<string[]> {
    const targets = [...this.all.values()].filter(
      (e) => (e.ownerKind === ownerKind && e.ownerId === ownerId) || (ownerKind === "agent" && e.ownerKind === "check_run" && e.agentId === ownerId),
    );
    await Promise.all(targets.map((e) => this.terminate(e.processId, reason)));
    // 和本机一样只报确认结束的：随连接断了的（lost）没确认，不算
    return targets.filter((e) => e.started && !e.lost).map((e) => e.processId);
  }

  /**
   * 启动时清理残留（4.10）：远端的记录在本机清不了，要等这台机器连上、助手报清理结果（4.4）才确认，所以这里总是 false。
   * 不是 remote: 的记录抛错（12.4 第 3 条）。
   */
  async cleanupRecord(rec: ManagedProcess): Promise<boolean> {
    if (!isRemoteProcessContainer(rec.container) || (rec.machineId ?? null) === null) {
      throw new Error(`进程记录 ${rec.id} 不是服务器上的（${rec.container}），远端的进程管理不碰它`);
    }
    return false;
  }

  // ---- 内部 ----

  private stateOf(session: LocalMuxSession): SessionState {
    let st = this.sessions.get(session);
    if (st) return st;
    const entries = new Map<string, Entry>();
    const off = session.onEvent((evt) => this.onEvent(session, evt));
    st = { entries, off };
    this.sessions.set(session, st);
    const mine = st;
    void session.closed.then(() => {
      mine.off();
      this.sessions.delete(session);
      for (const e of mine.entries.values()) {
        if (e.exit !== null || e.done) continue;
        e.exitSeen.resolve();
        // 还在起的由 spawn 那一路处理（请求会收到 ConnectionClosedError，或者登记上以后看到连接已断）
        if (e.started) void this.lost(e);
      }
    });
    return st;
  }

  private onEvent(session: LocalMuxSession, evt: Evt): void {
    if (evt.event !== "proc.exited") return;
    const parsed = procExitedEvtSchema.safeParse(evt);
    if (!parsed.success) {
      session.mux.protocolError(new ProtocolError(`proc.exited 校验不过：${parsed.error.issues[0]?.message ?? ""}`));
      return;
    }
    const st = this.sessions.get(session);
    const e = st?.entries.get(parsed.data.processId);
    if (!e) {
      this.logger.warn("服务器报了一个这条连接上没有的进程退出，丢掉", { processId: parsed.data.processId });
      return;
    }
    if (e.exit !== null || e.done) return;
    e.exit = { code: parsed.data.code, signal: parsed.data.signal };
    e.exitSeen.resolve();
    if (e.started) void this.finish(e);
  }

  private async requestTerminate(e: Entry): Promise<void> {
    if (e.session.isClosed) return;
    let r: { exited: boolean };
    try {
      r = (await e.session.request("proc.terminate", { processId: e.processId, timeoutMs: this.deps.terminateTimeoutMs ?? REMOTE_TERMINATE_TIMEOUT_MS })) as { exited: boolean };
    } catch (err) {
      // 连接断了：照断线收尾（lost）
      if (err instanceof ConnectionClosedError) return;
      // 已经退出、等着 proc.exited 的：不算失败
      if (err instanceof RemoteOpError && err.code === "unknown_process" && e.exit !== null) return;
      throw err;
    }
    if (!r.exited) throw new Error(`服务器上没能确认进程 ${e.processId} 的进程树已经结束`);
  }

  /** 进程树确认结束（proc.exited）：等输出发完，提交 process.exited，接受了发 proc.forget。 */
  private async finish(e: Entry): Promise<void> {
    const exit = e.exit as { code: number | null; signal: string | null };
    let timedOut = false;
    await Promise.race([
      e.streamsEnded,
      delay(this.deps.streamCloseTimeoutMs ?? 5_000).then(() => {
        timedOut = true;
      }),
    ]);
    if (timedOut) this.logger.warn("服务器上的进程树已结束，但输出通道还没发完，强行断开", { processId: e.processId });
    for (const c of e.channels) c.destroy();
    let accepted = false;
    try {
      const r = await this.submit(cmdIds.processExited(e.processId), {
        type: "process.exited",
        payload: { processId: e.processId, exitCode: exit.code, signal: exit.signal, terminateReason: e.terminateReason },
      });
      if (r.status === "accepted") accepted = true;
      else this.logger.warn("process.exited 被拒绝", { processId: e.processId, message: r.message });
    } catch (err) {
      this.logger.error("提交 process.exited 失败", { processId: e.processId, error: errText(err) });
    }
    // 4.2 删记录的第 1 种情况：本机已经记了退出。连接断了的话，下次连上助手照 4.4 判成没了，本机那时已不是 running，丢掉
    if (accepted && !e.session.isClosed) {
      await e.session.request("proc.forget", { processId: e.processId }).catch((err: unknown) => this.logger.warn("让服务器删运行记录失败", { processId: e.processId, error: errText(err) }));
    }
    this.settle(e, { code: exit.code, signal: exit.signal });
  }

  /** 随连接断了（4.6 第 6 条）：不提交 process.exited，等 machine.link 提交完再让驱动、监工收尾。 */
  private async lost(e: Entry): Promise<void> {
    if (e.done) return;
    e.done = true;
    e.lost = true;
    for (const c of e.channels) c.destroy();
    // 连接管理也在会话关掉时报 offline：让它先报上（它先挂的监听，一般已经报了；这里再让一轮，不靠监听的先后）
    await new Promise<void>((r) => setImmediate(r));
    const settled = this.deps.linkSettled?.(e.machineId);
    if (settled) await Promise.race([settled.catch(() => {}), delay(LINK_SETTLE_TIMEOUT_MS)]);
    this.settle(e, { code: null, signal: null, lost: true });
  }

  private settle(e: Entry, exit: ManagedExit): void {
    e.done = true;
    this.sessions.get(e.session)?.entries.delete(e.processId);
    this.all.delete(e.processId);
    e.exited.resolve(exit);
    e.settled.resolve();
  }

  /** 没登记上的进程：杀掉、等它退出，让助手删记录。连接断了就交给助手的断线收尾（4.3）。 */
  private async killUnregistered(e: Entry): Promise<void> {
    if (e.session.isClosed) return;
    await this.requestTerminate(e).catch((err: unknown) => this.logger.warn("结束没登记上的服务器进程失败", { processId: e.processId, error: errText(err) }));
    await Promise.race([e.exitSeen.promise, delay(this.deps.terminateTimeoutMs ?? REMOTE_TERMINATE_TIMEOUT_MS)]);
    if (e.exit !== null && !e.session.isClosed) {
      await e.session.request("proc.forget", { processId: e.processId }).catch(() => {});
    }
  }

  private submit(commandId: string, body: CommandBody): Promise<CommandOutcome> {
    const cmd: Command = { commandId, actor: "process", issuedAt: this.deps.clock.now(), body };
    return this.deps.sink.submit(cmd);
  }
}
