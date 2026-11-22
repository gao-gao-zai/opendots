// SPDX-License-Identifier: GPL-3.0-or-later
// 动作执行器（m1-spec 5.5）：按排队键分组，组内严格按写入顺序、同一时间只跑一个，组之间并发。
// 结果作为 effect.result 命令送回（cmd:eff:<effectId>，5.2）：每个动作只送一次最终结果，重试在执行器里完成。
// 停止（4.5）：标为"已被停止"的动作中止信号，结束后以"已取消"提交，不重试。
import { ids, type Command, type EffectRecord } from "@opendots/contracts";
import { EffectFatalError, type Clock, type CommandSink, type EffectContext, type EffectHandlers } from "../types.ts";
import { defaultBackoff } from "./backoff.ts";
import { consoleLogger, errorMessage, type Logger } from "./logger.ts";
import { clampDelay, realScheduler, type Scheduler, type TimerHandle } from "./scheduler.ts";
import { mergeSteers, takeSteerBatch } from "./steer.ts";
import type { EffectFinalStatus, EffectStore } from "./store.ts";

export interface EffectExecutorDeps {
  effects: EffectStore;
  sink: CommandSink;
  handlers: Partial<EffectHandlers>;
  clock: Clock;
  /** settings.executor.maxAttempts，每次用到时读。 */
  maxAttempts: () => number;
  /** 同步检查后立刻 claim；共用的状态/租约不能在两者之间被其他动作越过。 */
  canStart?: (effect: EffectRecord) => boolean;
  /** 第 n 次尝试失败后等多久（毫秒）。默认 1、2、4……秒，最多 60 秒。 */
  backoff?: (attempt: number) => number;
  scheduler?: Scheduler;
  logger?: Logger;
}

/** 总线每次提交后告诉执行器的内容（5.1）。 */
export interface CommitNotice {
  effects?: readonly { effectId: string }[];
  cancelEffectIds?: readonly string[];
  stopRequestedEffectIds?: readonly string[];
}

export interface DrainOptions {
  /** 也等还没到时间的动作（要靠时间往前走）。默认不等。 */
  includeDelayed?: boolean;
}

/** 以"已取消"提交时的说明。 */
export const STOPPED_MESSAGE = "stop requested";

type AnyHandler = (effect: EffectRecord, ctx: EffectContext) => Promise<unknown>;

interface Run {
  /** 这次执行包含的动作：第一条是队头，合并插话时有多条。 */
  records: EffectRecord[];
  queueKey: string;
  controller: AbortController;
  stopRequested: boolean;
  /** 服务关闭时中止的：不提交结果、不改状态，留给重启恢复。 */
  abandoned: boolean;
  done: Promise<void>;
}

type Settled = { ok: true; result: unknown } | { ok: false; error: unknown };

/** 动作结果命令（5.3 的 effect.result）。 */
export function effectResultCommand(
  r: EffectRecord,
  outcome: EffectFinalStatus,
  result: unknown,
  error: string | null,
  issuedAt: string,
): Command {
  return {
    commandId: ids.effectResult(r.effectId),
    actor: "executor",
    issuedAt,
    body: {
      type: "effect.result",
      payload: { effectId: r.effectId, effectType: r.body.type, outcome, result: result ?? null, error },
    },
  };
}

function isFatal(e: unknown): e is EffectFatalError {
  if (e instanceof EffectFatalError) return true;
  return (
    e instanceof Error && e.name === "EffectFatalError" && typeof (e as { failureKind?: unknown }).failureKind === "string"
  );
}

/** 按排队键分组；Map 保持插入顺序，所以组的顺序也是最早的动作在前。 */
function groupByQueue(rows: readonly EffectRecord[]): Map<string, EffectRecord[]> {
  const groups = new Map<string, EffectRecord[]>();
  for (const r of rows) {
    const g = groups.get(r.queueKey);
    if (g) g.push(r);
    else groups.set(r.queueKey, [r]);
  }
  return groups;
}

export class EffectExecutor {
  private readonly deps: EffectExecutorDeps;
  private readonly backoff: (attempt: number) => number;
  private readonly scheduler: Scheduler;
  private readonly logger: Logger;
  /** effectId → 正在跑的那次执行（合并的几条指向同一个）。 */
  private readonly runs = new Map<string, Run>();
  /** queueKey → 正在跑的那次执行。 */
  private readonly busy = new Map<string, Run>();
  private readonly sleeps = new Set<{ handle: TimerHandle; resolve: (ok: boolean) => void }>();
  private drainWaiters: { resolve: () => void; includeDelayed: boolean }[] = [];
  private wake: { at: number; handle: TimerHandle } | null = null;
  private started = false;
  private pumping = false;
  private repump = false;

  constructor(deps: EffectExecutorDeps) {
    this.deps = deps;
    this.backoff = deps.backoff ?? defaultBackoff;
    this.scheduler = deps.scheduler ?? realScheduler;
    this.logger = deps.logger ?? consoleLogger;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.pump();
  }

  /**
   * 不再认领新的动作，等正在跑的结束。abort 为 true 时中止它们：中止的不提交结果、保持 running，
   * 下次启动由 recoverOnStart 处理。
   */
  async stop(opts: { abort?: boolean } = {}): Promise<void> {
    this.started = false;
    this.clearWake();
    for (const s of this.sleeps) {
      this.scheduler.clearTimeout(s.handle);
      s.resolve(false);
    }
    this.sleeps.clear();
    const runs = new Set(this.runs.values());
    if (opts.abort) {
      for (const r of runs) {
        if (r.stopRequested) continue;
        r.abandoned = true;
        r.controller.abort();
      }
    }
    await Promise.allSettled([...runs].map((r) => r.done));
    this.checkDrain();
  }

  /** 总线提交之后调用：唤醒调度；正在跑、被标为"已被停止"或被取消的，中止信号。 */
  notifyCommitted(n: CommitNotice = {}): void {
    for (const id of [...(n.stopRequestedEffectIds ?? []), ...(n.cancelEffectIds ?? [])]) {
      const run = this.runs.get(id);
      if (run && !run.stopRequested) {
        run.stopRequested = true;
        run.controller.abort();
      }
    }
    this.pump();
  }

  /**
   * 重启恢复（5.8 第 5 步之后调用，也就是对账命令提交之后）：上次进程留下的 running，
   * 已被停止的以"已取消"提交并结束；其余退回 pending。
   */
  async recoverOnStart(): Promise<void> {
    for (const r of this.deps.effects.listOpen()) {
      if (r.status !== "running" || this.runs.has(r.effectId)) continue;
      const now = this.deps.clock.now();
      if (r.stopRequested) {
        if (await this.submitResult(effectResultCommand(r, "cancelled", null, STOPPED_MESSAGE, now))) {
          this.deps.effects.finish(r.effectId, "cancelled", STOPPED_MESSAGE, this.deps.clock.now());
        }
      } else {
        this.deps.effects.requeue(r.effectId, r.availableAt, r.lastError, now);
      }
    }
    this.pump();
  }

  /** 等到没有可以跑的、也没有正在跑的动作（测试用）。还没到时间的默认不等。 */
  drain(opts: DrainOptions = {}): Promise<void> {
    return new Promise((resolve) => {
      this.drainWaiters.push({ resolve, includeDelayed: opts.includeDelayed ?? false });
      this.pump();
    });
  }

  /** 正在跑的动作编号。 */
  runningEffectIds(): string[] {
    return [...this.runs.keys()];
  }

  // ---------- 调度 ----------

  private pump(): void {
    if (this.pumping) {
      this.repump = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.repump = false;
        if (this.started) this.pumpOnce();
      } while (this.repump);
    } catch (e) {
      this.logger.error("executor: 调度失败", { error: errorMessage(e) });
    } finally {
      this.pumping = false;
    }
    this.checkDrain();
  }

  private pumpOnce(): void {
    const nowMs = this.deps.clock.nowMs();
    let nextAt: number | null = null;
    for (const [queueKey, rows] of groupByQueue(this.deps.effects.listOpen())) {
      if (this.busy.has(queueKey)) continue;
      const head = rows[0]!;
      // 队头是上次进程留下的 running：等 recoverOnStart，后面的不能越过它。
      if (head.status !== "pending") continue;
      const at = Date.parse(head.availableAt);
      if (at > nowMs) {
        nextAt = nextAt === null ? at : Math.min(nextAt, at);
        continue;
      }
      if (this.deps.canStart && !this.deps.canStart(head)) continue;
      this.launch(queueKey, takeSteerBatch(rows, nowMs));
    }
    this.armWake(nextAt);
  }

  private launch(queueKey: string, batch: EffectRecord[]): void {
    const now = this.deps.clock.now();
    const claimed: EffectRecord[] = [];
    for (const r of batch) {
      const c = this.deps.effects.claim(r.effectId, now);
      if (!c) break;
      claimed.push(c);
    }
    if (claimed.length === 0) return;
    const run: Run = {
      records: claimed,
      queueKey,
      controller: new AbortController(),
      stopRequested: claimed.some((r) => r.stopRequested),
      abandoned: false,
      done: Promise.resolve(),
    };
    for (const r of claimed) this.runs.set(r.effectId, run);
    this.busy.set(queueKey, run);
    run.done = this.execute(run)
      .catch((e: unknown) => {
        this.logger.error("executor: 执行动作出错", { effectId: claimed[0]!.effectId, error: errorMessage(e) });
      })
      .finally(() => {
        for (const r of run.records) if (this.runs.get(r.effectId) === run) this.runs.delete(r.effectId);
        if (this.busy.get(queueKey) === run) this.busy.delete(queueKey);
        this.pump();
      });
  }

  private async execute(run: Run): Promise<void> {
    const head = run.records[0]!;
    const type = head.body.type;
    if (this.stopFlagged(run)) {
      await this.settle(run, "cancelled", null, STOPPED_MESSAGE);
      return;
    }
    const handler = this.deps.handlers[type] as unknown as AnyHandler | undefined;
    if (!handler) {
      const message = `no handler for ${type}`;
      await this.settle(run, "failed", { failureKind: "other", message }, message);
      return;
    }
    const record = type === "agent.steer" ? mergeSteers(run.records) : head;
    let settled: Settled;
    try {
      settled = { ok: true, result: await handler(record, { attempt: head.attemptCount, signal: run.controller.signal }) };
    } catch (error) {
      settled = { ok: false, error };
    }
    if (run.abandoned) return;
    // 停止优先：不管处理函数怎么结束，都以"已取消"提交，不重试（4.5）。
    if (this.stopFlagged(run)) {
      await this.settle(run, "cancelled", settled.ok ? settled.result : null, STOPPED_MESSAGE);
      return;
    }
    if (settled.ok) {
      await this.settle(run, "succeeded", settled.result, null);
      return;
    }
    const message = errorMessage(settled.error);
    if (isFatal(settled.error)) {
      await this.settle(run, "failed", { failureKind: settled.error.failureKind, message }, message);
      return;
    }
    if (head.attemptCount < this.deps.maxAttempts()) {
      const nowMs = this.deps.clock.nowMs();
      const availableAt = new Date(nowMs + Math.max(0, this.backoff(head.attemptCount))).toISOString();
      const now = new Date(nowMs).toISOString();
      for (const r of run.records) this.deps.effects.requeue(r.effectId, availableAt, message, now);
      return;
    }
    await this.settle(run, "failed", { failureKind: "other", message }, message);
  }

  /** 内存里或表里标了"已被停止"，或者已经被总线取消。 */
  private stopFlagged(run: Run): boolean {
    if (run.stopRequested) return true;
    for (const r of run.records) {
      const cur = this.deps.effects.get(r.effectId);
      if (cur && (cur.stopRequested || cur.status === "cancelled")) {
        run.stopRequested = true;
        return true;
      }
    }
    return false;
  }

  /** 逐条提交结果，送到之后再标为结束；合并的插话每条都提交同样的结果。 */
  private async settle(run: Run, outcome: EffectFinalStatus, result: unknown, error: string | null): Promise<void> {
    for (const r of run.records) {
      const ok = await this.submitResult(effectResultCommand(r, outcome, result, error, this.deps.clock.now()));
      // 停了还没送到：保持 running，重启后恢复，同一个命令编号去重。
      if (!ok) return;
      this.deps.effects.finish(r.effectId, outcome, error, this.deps.clock.now());
    }
  }

  /** 提交失败（抛错）时退避重试，不重跑处理函数；执行器停了就放弃，返回 false。 */
  private async submitResult(cmd: Command): Promise<boolean> {
    for (let n = 1; ; n++) {
      try {
        const out = await this.deps.sink.submit(cmd);
        if (out.status === "rejected") {
          this.logger.warn("executor: effect.result 被拒绝", { commandId: cmd.commandId, code: out.code, message: out.message });
        }
        return true;
      } catch (e) {
        this.logger.error("executor: 提交 effect.result 失败", { commandId: cmd.commandId, attempt: n, error: errorMessage(e) });
        if (!this.started) return false;
        if (!(await this.sleep(this.backoff(n)))) return false;
      }
    }
  }

  private sleep(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const entry: { handle: TimerHandle; resolve: (ok: boolean) => void } = { handle: null, resolve };
      entry.handle = this.scheduler.setTimeout(() => {
        this.sleeps.delete(entry);
        resolve(true);
      }, clampDelay(ms));
      this.sleeps.add(entry);
    });
  }

  private armWake(at: number | null): void {
    if (at === null) {
      this.clearWake();
      return;
    }
    if (this.wake?.at === at) return;
    this.clearWake();
    const wake: { at: number; handle: TimerHandle } = { at, handle: null };
    wake.handle = this.scheduler.setTimeout(() => {
      if (this.wake === wake) this.wake = null;
      this.pump();
    }, clampDelay(at - this.deps.clock.nowMs()));
    this.wake = wake;
  }

  private clearWake(): void {
    if (this.wake) {
      this.scheduler.clearTimeout(this.wake.handle);
      this.wake = null;
    }
  }

  private checkDrain(): void {
    if (this.drainWaiters.length === 0 || this.pumping || this.runs.size > 0) return;
    let runnable = false;
    let delayed = false;
    if (this.started) {
      const nowMs = this.deps.clock.nowMs();
      for (const rows of groupByQueue(this.deps.effects.listOpen()).values()) {
        const head = rows[0]!;
        if (head.status !== "pending") continue;
        if (Date.parse(head.availableAt) > nowMs) delayed = true;
        else runnable = true;
      }
    }
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const w of waiters) {
      if (runnable || (w.includeDelayed && delayed)) this.drainWaiters.push(w);
      else w.resolve();
    }
  }
}
