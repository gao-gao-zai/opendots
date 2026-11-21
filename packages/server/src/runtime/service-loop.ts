// SPDX-License-Identifier: GPL-3.0-or-later
// main.ts 的循环（m5-spec 10.3 第 8 步）：一个进程里先后跑多个服务。每一轮建一个服务、启动，等三件事之一：
// - 关闭信号（Ctrl-C、SIGTERM）：正常关闭，结束循环；
//   启动途中来的（m6-spec 4.5：托盘的 shutdown、stdin 结束、SIGHUP）打断启动，不等第 6 步做完：第 1～4 步（startLocked()：
//   开库、迁移、起 HTTP）不打断，做完再看有没有要关；第 6 步（unlock()）和关闭信号赛跑，关闭信号先到就 stop()，
//   第 6 步在下一个检查点停下（app.ts 的 stillStarting），等它停下、服务关完再返回（不调 onStarted）。每一轮建服务之前也看一眼，
//   已经要关的就不建；
// - 服务请求同进程重启（搬家、搬家失败后在原地重启）：关掉旧服务（HTTP、日志、数据库、实例锁），做 afterStop（E2 复制 logs/），
//   再用新的数据目录（和交过来的主密钥）建下一个，端口不变；关旧服务、做 afterStop 的空档里来了关闭信号（托盘发 shutdown 之类），
//   就不开下一轮，直接结束（m6-spec 4.8：托盘看到的是 moving → stopping → bye，不是再起一遍才关）；
// - 启动失败（第 1～4 步、第 6 步，口令模式下解锁之后在后台做的第 6 步）：尽量收干净，抛出去，main.ts 以非零退出码退出。
// 拆成单独的模块是为了能测：main.ts 一加载就跑，没法直接测。
import type { RestartRequest } from "../app.ts";

/** 循环要用到的那部分服务。 */
export interface LoopService {
  /** 第 1～4 步（自检、开库、迁移、起 HTTP）：不打断。 */
  startLocked(): Promise<void>;
  /** 第 6 步：被 stop() 打断时不 reject（whenOpen() 也不落定）。 */
  unlock(): Promise<void>;
  stop(): Promise<void>;
  whenOpen(): Promise<void>;
  readonly restartRequested: Promise<RestartRequest>;
  /** 口令模式下锁着（还有挡着的）：不接着做第 6 步，等网页上解锁。 */
  readonly gateControl: { isHeld(): boolean };
}

export interface LoopRound {
  /** 第几轮，从 0 开始。 */
  round: number;
  dataDir: string;
  masterKeyFile: string;
  /** 上一轮交过来的、已经解开的主密钥；第一轮和不交的时候为 null。 */
  unlockedKey: Buffer | null;
  /** 为什么有这一轮（第一轮是 "start"）。 */
  reason: string;
}

export type LoopOutcome = { kind: "shutdown"; signal: string };

export interface ServiceLoopDeps<S extends LoopService> {
  initial: { dataDir: string; masterKeyFile: string };
  /** 按数据目录算主密钥文件（重启请求没给时用，defaultMasterKeyFile）。 */
  masterKeyFileFor(dataDir: string): string;
  /** 建这一轮的服务（换日志、崩溃日志的目录也在这里做）。抛错就结束循环（交过来的主密钥清零）。 */
  create(round: LoopRound): S;
  /** 关闭信号：resolve 时正常关闭。 */
  shutdown: Promise<string>;
  /**
   * 同步地看关闭信号来了没有（没来为 null）：shutdown 在调 runServiceLoop 之前就 resolve 了的（托盘一起服务就发了 shutdown），
   * then 要等一个微任务才知道，第一轮建服务之前要马上看得到。不给时只看 shutdown。
   */
  shutdownRequested?(): string | null;
  /** 这一轮的服务启动了（第 6 步做完，或者口令模式下锁着）。启动被关闭信号打断的不调（调 onInterrupted）。 */
  onStarted?(service: S, round: LoopRound): void;
  /**
   * 启动被关闭信号打断（第 1～4 步已经做完、HTTP 起来了）：stop() 已经开始（关口已经是 quiesced），等它关完之前调用。
   * main.ts 在这里开始发 state（报 stopping），不写"已启动"。
   */
  onInterrupted?(service: S, round: LoopRound, signal: string): void;
  /** 启动失败（startLocked()、unlock() 抛错，或者口令模式下解锁以后第 6 步在后台失败）：在关掉服务之前调用（日志要在数据库关掉之前写，脱敏要读密钥库）。 */
  onStartFailed?(service: S, error: unknown): void;
  /** 旧服务已经关掉，马上建下一轮。 */
  onRestart?(request: RestartRequest): void;
  /** afterStop 出错。 */
  onAfterStopError?(error: unknown): void;
  /** 启动失败时关服务最多等多久（毫秒），默认 10 秒。 */
  stopTimeoutMs?: number;
}

/** 启动到一半失败时尽量收干净（已经起来的子进程不能留着没人管），有上限地等。 */
async function stopQuietly(service: LoopService, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    service.stop().catch(() => {}),
    new Promise<void>((r) => {
      timer = setTimeout(r, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

const NEVER = new Promise<never>(() => {});

export async function runServiceLoop<S extends LoopService>(deps: ServiceLoopDeps<S>): Promise<LoopOutcome> {
  const stopTimeout = deps.stopTimeoutMs ?? 10_000;
  // 关闭信号来了没有（同步可查：重启的空档里要看一眼）
  const asked: { signal: string | null } = { signal: null };
  void deps.shutdown.then((signal) => {
    asked.signal = signal;
  });
  const stopNow = (): string | null => asked.signal ?? deps.shutdownRequested?.() ?? null;
  let next: LoopRound = { round: 0, ...deps.initial, unlockedKey: null, reason: "start" };
  for (;;) {
    const round = next;
    // 建服务之前就要关了（托盘一起服务就发了 shutdown、关了 stdin）：不建，交过来的主密钥没人用了，清零
    const early = stopNow();
    if (early !== null) {
      round.unlockedKey?.fill(0);
      return { kind: "shutdown", signal: early };
    }
    let service: S;
    try {
      service = deps.create(round);
    } catch (e) {
      // 没建起来：交过来的主密钥没人管了，清零（审查 E1-CARRIED-KEY-NOT-ZEROED-EARLY-FAIL）
      round.unlockedKey?.fill(0);
      throw e;
    }
    /** 启动失败：先 onStartFailed、再尽量关掉，抛出去。 */
    const failStart = async (e: unknown): Promise<never> => {
      deps.onStartFailed?.(service, e);
      await stopQuietly(service, stopTimeout);
      // 关服务会清零（密钥库的 close()）；关不完（超时）的也在这里清零，循环到此结束
      round.unlockedKey?.fill(0);
      throw e;
    };
    // 第 1～4 步：不打断（半截的开库、迁移、起 HTTP 不去关），做完再看有没有要关
    try {
      await service.startLocked();
    } catch (e) {
      await failStart(e);
    }
    let interrupted = stopNow();
    // 第 6 步（锁着的不做，等网页上解锁）：和关闭信号赛跑
    let opening: Promise<{ error: unknown } | null> | null = null;
    if (interrupted === null && !service.gateControl.isHeld()) {
      opening = service.unlock().then(
        () => null,
        (error: unknown) => ({ error }),
      );
      const first = await Promise.race([opening.then((r) => ({ kind: "opened" as const, r })), deps.shutdown.then((signal) => ({ kind: "shutdown" as const, signal }))]);
      if (first.kind === "shutdown") interrupted = first.signal;
      else if (first.r) await failStart(first.r.error);
    }
    if (interrupted !== null) {
      // 先 stop()：同步设好 quiesce（第 6 步到下一个检查点停下，不再起东西；关口成了 quiesced），再告诉 main.ts
      const stopping = service.stop();
      deps.onInterrupted?.(service, round, interrupted);
      await stopping;
      // stop() 等过第 6 步停下了；这里只是把它收下（被打断的不算失败。同时真的失败了的也不再报：已经在关了）
      if (opening) await opening;
      return { kind: "shutdown", signal: interrupted };
    }
    deps.onStarted?.(service, round);
    type Ev = { kind: "shutdown"; signal: string } | { kind: "restart"; request: RestartRequest } | { kind: "failed"; error: unknown };
    const ev = await Promise.race<Ev>([
      deps.shutdown.then((signal) => ({ kind: "shutdown", signal })),
      service.restartRequested.then((request) => ({ kind: "restart", request })),
      service.whenOpen().then(
        () => NEVER,
        (error: unknown) => ({ kind: "failed", error }),
      ),
    ]);
    if (ev.kind === "shutdown") {
      await service.stop();
      return ev;
    }
    if (ev.kind === "failed") {
      deps.onStartFailed?.(service, ev.error);
      await stopQuietly(service, stopTimeout);
      round.unlockedKey?.fill(0);
      throw ev.error;
    }
    const req = ev.request;
    try {
      await service.stop();
    } catch (e) {
      // 旧服务没关干净：交过来的主密钥清零，不带着它接着跑
      req.unlockedKey?.fill(0);
      throw e;
    }
    if (req.afterStop) {
      try {
        await req.afterStop();
      } catch (e) {
        deps.onAfterStopError?.(e);
      }
    }
    // 重启的空档里要关了：不开下一轮（旧服务已经关掉了），交过来的主密钥没人用了，清零
    const gap = stopNow();
    if (gap !== null) {
      req.unlockedKey?.fill(0);
      return { kind: "shutdown", signal: gap };
    }
    deps.onRestart?.(req);
    next = {
      round: round.round + 1,
      dataDir: req.dataDir,
      masterKeyFile: req.masterKeyFile ?? deps.masterKeyFileFor(req.dataDir),
      unlockedKey: req.unlockedKey,
      reason: req.reason,
    };
  }
}
