// SPDX-License-Identifier: GPL-3.0-or-later
// main.ts 的循环（m5-spec 10.3 第 8 步）：一个进程里先后跑多个服务。每一轮建一个服务、启动，等三件事之一：
// - 关闭信号（Ctrl-C、SIGTERM）：正常关闭，结束循环；
// - 服务请求同进程重启（搬家、搬家失败后在原地重启）：关掉旧服务（HTTP、日志、数据库、实例锁），做 afterStop（E2 复制 logs/），
//   再用新的数据目录（和交过来的主密钥）建下一个，端口不变；关旧服务、做 afterStop 的空档里来了关闭信号（托盘发 shutdown 之类），
//   就不开下一轮，直接结束（m6-spec 4.8：托盘看到的是 moving → stopping → bye，不是再起一遍才关）；
// - 启动的第 6 步失败（口令模式解锁之后在后台做的）：尽量收干净，抛出去，main.ts 以非零退出码退出。
// 拆成单独的模块是为了能测：main.ts 一加载就跑，没法直接测。
import type { RestartRequest } from "../app.ts";

/** 循环要用到的那部分服务。 */
export interface LoopService {
  start(): Promise<void>;
  stop(): Promise<void>;
  whenOpen(): Promise<void>;
  readonly restartRequested: Promise<RestartRequest>;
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
  /** 这一轮的服务启动了（可能还锁着）。 */
  onStarted?(service: S, round: LoopRound): void;
  /** 启动失败（start() 抛错，或者第 6 步在后台失败）：在关掉服务之前调用（日志要在数据库关掉之前写，脱敏要读密钥库）。 */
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
  let next: LoopRound = { round: 0, ...deps.initial, unlockedKey: null, reason: "start" };
  for (;;) {
    const round = next;
    let service: S;
    try {
      service = deps.create(round);
    } catch (e) {
      // 没建起来：交过来的主密钥没人管了，清零（审查 E1-CARRIED-KEY-NOT-ZEROED-EARLY-FAIL）
      round.unlockedKey?.fill(0);
      throw e;
    }
    try {
      await service.start();
    } catch (e) {
      deps.onStartFailed?.(service, e);
      await stopQuietly(service, stopTimeout);
      // 关服务会清零（密钥库的 close()）；关不完（超时）的也在这里清零，循环到此结束
      round.unlockedKey?.fill(0);
      throw e;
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
    if (asked.signal !== null) {
      req.unlockedKey?.fill(0);
      return { kind: "shutdown", signal: asked.signal };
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
